import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  PORTFOLIO_CONTROLLER_ACTIONS,
  PORTFOLIO_CONTROLLER_AGENT_PRESET,
  PORTFOLIO_CONTROLLER_PROMPT_MARKER,
  PORTFOLIO_CONTROLLER_SESSION_NAME,
  PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST,
  PORTFOLIO_CONTROLLER_TOOL_NAME,
  PORTFOLIO_CONTROLLER_WORKSPACE_TITLE,
  PORTFOLIO_HANDOFF_ACTION,
  PORTFOLIO_HANDOFF_NOTIFICATION_KIND,
  buildPortfolioHandoffNotification,
  isBatchInvocationEvidence,
  missingPlanTaskIds,
  portfolioControllerDshWorkspaceServices,
  portfolioControllerPrompt,
  portfolioControllerScopes,
  portfolioControllerStatePath,
  createPortfolioControllerOperations,
  portfolioControllerToolDenial,
  requiredPlanTaskIds,
  syncPortfolioControllerDshWorkspace,
} from '../src/portfolio-controller.js'
import {
  SESSION_NOTIFICATION_SOURCE_KIND,
  SessionNotificationQueue,
  buildSessionNotificationCard,
  createSessionNotificationMessage,
  sessionNotificationKey,
  sessionNotificationText,
} from '../src/session-notifications.js'
import { resolvePlanEntries } from '../src/workspace-run/plan.js'
import { createWorkerPolicyRegistry } from '../src/worker-policy.js'
import { FEISHU_SEND_TOOL_NAME } from '../src/notification-transport.js'
import { renderSchedulabilityLine } from '../src/feature-schedulability.js'
import { wakeupStateVersion } from '../src/wakeup-state-version.js'
import type { TaskView } from '../src/task-operations.js'
import type { WorkspaceRunTaskPlan } from '../src/workspace-run/contracts.js'

test('the Portfolio Controller has one deterministic Session name and marker', () => {
  assert.equal(PORTFOLIO_CONTROLLER_SESSION_NAME, 'portfolio-controller')
  assert.equal(PORTFOLIO_CONTROLLER_PROMPT_MARKER, 'Superagent Portfolio Controller')
  const prompt = portfolioControllerPrompt()
  assert.ok(prompt.includes(PORTFOLIO_CONTROLLER_PROMPT_MARKER))
  assert.match(prompt, /not bound to any Workspace/u)
  assert.match(prompt, /explicitly/u)
  assert.match(prompt, /cannot create or edit tickets/u)
  assert.match(prompt, /Context authority/u)
  assert.match(prompt, /permission/i)
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('need_you'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('status'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('authority_status'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('delegate'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('batch_authorize'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('batch_status'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('batch_open'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('batch_revoke'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('batch_advance'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('requestRepair'))
  assert.match(prompt, /workspace-dispatch/)
  assert.match(prompt, /batch_authorize/)
  assert.match(prompt, /authority_status/)
  assert.match(prompt, /run authority/u)
  assert.match(prompt, /SUPERAGENT_AUTO_SCHEDULE/u)
  assert.match(prompt, /without waiting for a per-run human command/u)
  assert.match(prompt, /SUPERAGENT_REPORT <state>/u)
  assert.match(prompt, /Host message/u)
  assert.equal(prompt.includes('send_message'), false, 'the controller prompt no longer names a messaging tool')
  assert.match(prompt, /- "completed":/u)
  assert.match(prompt, /- "need-human":/u)
  assert.match(prompt, /- "failed":/u)
  assert.match(prompt, /batch_advance/u)
  assert.match(prompt, /planRequired/u, 'the controller re-reads the current plan frontier before delegate')
  assert.match(prompt, /plan-stale/u, 'the controller knows the Host refuses a stale plan before granting')
  assert.match(prompt, /humanTitle/u, 'the controller writes the human title for a major repair request')
  assert.match(prompt, /humanHowToReply/u, 'the controller writes the fourth line too')
  assert.match(prompt, /never a directory, ticket id, Worker, UUID, raw error or tool name/u,
    'the written text must stay human-readable')
  assert.match(prompt, /routine request never notifies/u, 'a routine request produces no human notification')
  assert.match(prompt, /Settling or closing the request stops the notification/u)
  assert.match(prompt, /you may not approve or settle it/u, 'the controller never approves its own request')
})

function taskForPlan(id: string, execution: string, eligibility: string): TaskView {
  return {
    id,
    number: id.split('/')[1] ?? '',
    execution,
    eligibility,
  } as unknown as TaskView
}

test('the delegate plan frontier mirrors the start gate: pending non-ineligible Tasks need an input', () => {
  const tasks = [
    taskForPlan('alpha/01', 'pending', 'ready'),
    taskForPlan('alpha/02', 'pending', 'waiting'),
    taskForPlan('alpha/03', 'pending', 'ineligible'),
    taskForPlan('alpha/04', 'draft', 'not-pending'),
    taskForPlan('alpha/05', 'running', 'not-pending'),
    taskForPlan('alpha/06', 'done', 'not-pending'),
  ]
  assert.deepEqual(
    requiredPlanTaskIds(tasks),
    ['alpha/01', 'alpha/02'],
    'ready and waiting pending Tasks both need a Task Packet input; ineligible and non-pending ones do not',
  )
  assert.deepEqual(
    missingPlanTaskIds(tasks, new Map([['alpha/01', {}]])),
    ['alpha/02'],
  )
})

test('a snapshot-only plan is complete until 13 turns pending, then the current frontier reports it missing', () => {
  // The auto-schedule wake snapshot saw only 14: 13 was still blocked (execution
  // not pending), so the plan built from that snapshot was complete.
  const snapshot = [taskForPlan('alpha/14', 'pending', 'ready')]
  const snapshotPlan = resolvePlanEntries(
    [{ task: 'alpha/14' } as WorkspaceRunTaskPlan],
    'alpha',
    snapshot,
  )
  assert.deepEqual(missingPlanTaskIds(snapshot, snapshotPlan), [])

  // 13 becomes pending after the snapshot. The plan from the snapshot no
  // longer covers the CURRENT readiness frontier.
  const current = [
    taskForPlan('alpha/13', 'pending', 'ready'),
    taskForPlan('alpha/14', 'pending', 'ready'),
  ]
  assert.deepEqual(missingPlanTaskIds(current, snapshotPlan), ['alpha/13'])

  // Rebuilding the plan from the current frontier (ticket-number form works
  // through resolvePlanEntries) closes the gap.
  const refreshed = resolvePlanEntries(
    ([{ task: '13' }, { task: 'alpha/14' }] as WorkspaceRunTaskPlan[]),
    'alpha',
    current,
  )
  assert.deepEqual(missingPlanTaskIds(current, refreshed), [])
})

test('the Portfolio Controller whitelist allows its own tool, read-only tools and the notification transport', () => {
  assert.deepEqual(
    [...PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST],
    ['read', 'glob', 'grep', 'ask_user_question', PORTFOLIO_CONTROLLER_TOOL_NAME, FEISHU_SEND_TOOL_NAME],
  )
  assert.equal(PORTFOLIO_CONTROLLER_TOOL_NAME, 'superagent_portfolio')
  assert.equal(FEISHU_SEND_TOOL_NAME, 'feishu_send_to_chat')
  assert.ok(portfolioControllerPrompt().includes('feishu_send_to_chat'))
})

test('the controller preset id is dedicated and ensure passes it only when minting a new Session', async () => {
  assert.equal(PORTFOLIO_CONTROLLER_AGENT_PRESET, 'superagent-portfolio-controller')
  const root = await mkdtemp(join(tmpdir(), 'portfolio-controller-ensure-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    let state: { version: 1; controller?: Record<string, unknown> } = { version: 1 }
    const createCalls: Record<string, unknown>[] = []
    const promptCalls: unknown[] = []
    const store = {
      async read() { return structuredClone(state) },
      async run(mutator: (draft: typeof state) => unknown) {
        const draft = structuredClone(state)
        const result = await mutator(draft)
        state = draft
        return result
      },
    }
    const ctx = {
      get() { return undefined },
      logger: { warn() {} },
      sessionController: {
        async create(options: Record<string, unknown>) {
          createCalls.push(options)
          return { sessionId: options.sessionId, agentPreset: options.agentPreset }
        },
        async prompt(request: unknown) { promptCalls.push(request) },
      },
    }
    const operations = createPortfolioControllerOperations(ctx as unknown as Context, {
      workspace: {} as never,
      tasks: {} as never,
      runs: {} as never,
      store: store as never,
    })

    const created = await operations.ensure({ agent: {} as Agent })
    assert.equal(created.created, true)
    assert.equal(createCalls.length, 1)
    assert.equal(createCalls[0]?.agentPreset, PORTFOLIO_CONTROLLER_AGENT_PRESET,
      'a newly minted controller Session is created under the dedicated preset, never the deployment default')
    const persistedId = String(state.controller?.sessionId)
    assert.equal(created.sessionId, persistedId)
    assert.equal(promptCalls.length, 1, 'the new controller is still primed with the existing role prompt')

    // An already persisted controller Session is never recreated, rotated or
    // rewritten by ensure: it keeps its exact Session id and stored fields,
    // so a Session recorded under `standard` stays on that recorded preset
    // until a human confirms a migration.
    const before = structuredClone(state)
    const ensured = await operations.ensure({ agent: {} as Agent })
    assert.equal(ensured.created, false)
    assert.equal(ensured.sessionId, persistedId)
    assert.equal(createCalls.length, 1, 'ensure does not call sessionController.create for an existing controller')
    assert.deepEqual(state, before, 'ensure leaves the persisted controller record untouched')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(root, { recursive: true, force: true })
  }
})

/** Minimal Host seam for Worker policy reapplication tests: only tool visibility and events. */
function fakeWorkerPolicyHost(initialTools: readonly string[]) {
  const tools = new Set(initialTools)
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>()
  const activeRestrictions = new WeakMap<object, ReadonlySet<string>[]>()
  const installed: { agentId: string; deny: readonly string[] }[] = []
  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of listeners.get(event) ?? []) listener(...args)
  }
  const visibleNames = (agent: object): string[] => {
    const visible = [...tools]
    const filters = activeRestrictions.get(agent) ?? []
    return visible.filter(name => filters.every(filter => !filter.has(name)))
  }
  const host = {
    logger: { warn() {} },
    agents: { list: () => [] },
    on(event: string, listener: (...args: unknown[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
    effect(callback: () => unknown) {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    tools: {
      guard: () => () => {},
      getAll(scope?: object) {
        const names = scope === undefined ? [...tools] : visibleNames(scope)
        return names.map(name => ({ name }))
      },
    },
  }
  const makeAgent = (agentId: string) => {
    const agent = {
      id: agentId,
      session: { header: { origin: 'main' } },
    }
    const agentTools = {
      restrict(filter: { deny?: readonly string[] }) {
        const deny = new Set(filter.deny ?? [])
        const existing = activeRestrictions.get(agent) ?? []
        existing.push(deny)
        activeRestrictions.set(agent, existing)
        installed.push({ agentId, deny: [...deny].sort() })
        emit('tools/change')
        let released = false
        return () => {
          if (released) return
          released = true
          const current = activeRestrictions.get(agent) ?? []
          const index = current.indexOf(deny)
          if (index >= 0) current.splice(index, 1)
          emit('tools/change')
        }
      },
    }
    return Object.assign(agent, { ctx: { tools: agentTools } })
  }
  return {
    ctx: host as unknown as Context,
    tools,
    installed,
    visibleNames,
    makeAgent,
    emit,
    on: (event: string, ...args: unknown[]) => emit(event, ...args),
    created: async (agent: unknown) => {
      for (const listener of listeners.get('agent/created') ?? []) await listener({ agent })
    },
    dispose: (agent: unknown) => emit('agent/disposed', { agent }),
  }
}

test('the controller tool restriction is reapplied after tool registration changes and restored on resume', async () => {
  portfolioControllerScopes.set('controller-unit-policy')
  try {
    const host = fakeWorkerPolicyHost([
      'read', 'glob', 'grep', 'ask_user_question', 'superagent_portfolio', 'bash', 'write',
    ])
    const registry = createWorkerPolicyRegistry(host.ctx)

    const agent = host.makeAgent('controller-unit-policy')
    await host.created(agent)

    // The first restriction covers every non-allowlisted inherited tool and
    // keeps the controller's own allowlist visible.
    assert.deepEqual(host.installed.at(-1)?.deny, ['bash', 'write'])
    assert.deepEqual(host.visibleNames(agent).sort(), [
      'ask_user_question', 'glob', 'grep', 'read', 'superagent_portfolio',
    ])

    // A tool registered after the Agent was composed arrives with a
    // tools/change notification. The restriction is replaced, never dropped,
    // and keeps the cumulative deny set for the tools it already covered.
    host.tools.add('cua_run_code')
    host.tools.add('probe_late_tool')
    host.emit('tools/change')
    assert.deepEqual(host.installed.at(-1)?.deny, ['bash', 'cua_run_code', 'probe_late_tool', 'write'])
    assert.deepEqual(host.visibleNames(agent).sort(), [
      'ask_user_question', 'glob', 'grep', 'read', 'superagent_portfolio',
    ], 'a late whitelist-external tool never reaches the controller model list')

    // Disposing the Agent releases its restriction; resuming the same Session
    // id under a new Agent re-derives the same persistent boundary.
    host.dispose(agent)
    assert.deepEqual(host.visibleNames(agent).sort(), [
      'ask_user_question', 'bash', 'cua_run_code', 'glob', 'grep', 'probe_late_tool', 'read', 'superagent_portfolio', 'write',
    ])
    const resumed = host.makeAgent('controller-unit-policy')
    await host.created(resumed)
    assert.deepEqual(host.installed.at(-1)?.deny, ['bash', 'cua_run_code', 'probe_late_tool', 'write'])
    assert.deepEqual(host.visibleNames(resumed).sort(), [
      'ask_user_question', 'glob', 'grep', 'read', 'superagent_portfolio',
    ])

    // Another registration after resume is still covered.
    host.tools.add('apply_patch')
    host.emit('tools/change')
    assert.deepEqual(host.installed.at(-1)?.deny, ['apply_patch', 'bash', 'cua_run_code', 'probe_late_tool', 'write'])
    assert.deepEqual(host.visibleNames(resumed).sort(), [
      'ask_user_question', 'glob', 'grep', 'read', 'superagent_portfolio',
    ])
    registry.discardWorker('unused')
  } finally {
    portfolioControllerScopes.clear()
  }
})

test('only the exact controller Session is subject to the controller role guard', () => {
  portfolioControllerScopes.set('controller-session')
  try {
    // Outside the controller role nothing changes.
    assert.equal(portfolioControllerToolDenial('worker-session', 'read', {}), undefined)
    assert.equal(portfolioControllerToolDenial('worker-session', 'superagent_task', {}), undefined)

    // The controller may use read-only tools and its scheduling tool.
    assert.equal(portfolioControllerToolDenial('controller-session', 'read', {}), undefined)
    assert.equal(portfolioControllerToolDenial('controller-session', 'glob', {}), undefined)
    assert.equal(portfolioControllerToolDenial('controller-session', 'grep', {}), undefined)
    assert.equal(portfolioControllerToolDenial('controller-session', 'ask_user_question', {}), undefined)
    assert.equal(
      portfolioControllerToolDenial('controller-session', 'superagent_portfolio', { action: 'workspaces' }),
      undefined,
    )
    // The notification transport executes as the controller Session, so its
    // send tool must pass the same guard; the tool's arguments stay its own.
    assert.equal(
      portfolioControllerToolDenial('controller-session', FEISHU_SEND_TOOL_NAME, {
        chat: 'oc_notify',
        text: 'a notification',
      }),
      undefined,
    )
    for (const action of [
      'dispatch_options',
      'need_you',
      'status',
      'authority_status',
      'delegate',
      'batch_authorize',
      'batch_status',
      'batch_open',
      'batch_revoke',
      'batch_advance',
    ]) {
      assert.equal(
        portfolioControllerToolDenial('controller-session', 'superagent_portfolio', { action }),
        undefined,
      )
    }

    // Definition, Context and Workspace tools are refused with a stable code.
    for (const name of [
      'superagent_task',
      'superagent_context',
      'superagent_context_brief',
      'superagent_task_packet',
      'superagent_worker',
      'superagent_run',
      'superagent_review',
      'superagent_recover',
      'superagent_init',
      'superagent_workspace',
      'skill',
      'bash',
    ]) {
      const denial = portfolioControllerToolDenial('controller-session', name, {})
      assert.ok(denial, `${name} is refused for the controller`)
      assert.equal(denial.info?.code, 'PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED')
      assert.match(denial.reason, /Portfolio Controller whitelist/u)
    }

    // Only the scheduling/read actions of the controller tool are allowed.
    const forbidden = portfolioControllerToolDenial('controller-session', 'superagent_portfolio', {
      action: 'create_ticket',
    })
    assert.ok(forbidden)
    assert.equal(forbidden.info?.code, 'PORTFOLIO_CONTROLLER_ACTION_FORBIDDEN')
    assert.match(forbidden.reason, /schedules only/u)
  } finally {
    portfolioControllerScopes.clear()
  }
})

test('the controller state path lives in the plugin data directory', () => {
  assert.match(portfolioControllerStatePath().replaceAll('\\', '/'), /data\/dsh-superagent-workbench\/portfolio-controller\.json$/u)
})

interface FakeDshWorkspace {
  id: string
  path: string
  title: string
  sessionIds: string[]
  attachSession(sessionId: string): Promise<void>
}

function fakeDshWorkspaceServices(cwd: string, initial: { id: string; path: string; title: string }[]) {
  const state: FakeDshWorkspace[] = initial.map((workspace): FakeDshWorkspace => ({
    ...workspace,
    sessionIds: [] as string[],
    async attachSession(sessionId: string) {
      calls.attach.push([workspace.id, sessionId])
      if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId)
    },
  }))
  const calls = {
    create: 0,
    rename: [] as [string, string][],
    insertBefore: [] as [string, string | undefined][],
    attach: [] as [string, string][],
  }
  let next = 0
  const view = (workspace: FakeDshWorkspace) => ({
    workspaceId: workspace.id,
    path: workspace.path,
    title: workspace.title,
    sessionIds: [...workspace.sessionIds],
  })
  return {
    state,
    calls,
    controller: {
      async create(request: { path: string }) {
        calls.create += 1
        const existing = state.find(workspace => workspace.path === request.path)
        if (existing !== undefined) return { workspace: view(existing), created: false }
        const created = {
          id: `dsh-${++next}`,
          path: request.path,
          title: 'default-title',
          sessionIds: [] as string[],
          attachSession: async (sessionId: string) => {
            calls.attach.push([created.id, sessionId])
            if (!created.sessionIds.includes(sessionId)) created.sessionIds.unshift(sessionId)
          },
        }
        state.push(created)
        return { workspace: view(created), created: true }
      },
      async rename(request: { workspaceId: string; title: string }) {
        calls.rename.push([request.workspaceId, request.title])
        const workspace = state.find(candidate => candidate.id === request.workspaceId)
        assert.ok(workspace)
        workspace.title = request.title
        return { workspace: view(workspace) }
      },
      async insertBefore(request: { workspaceId: string; beforeWorkspaceId?: string }) {
        calls.insertBefore.push([request.workspaceId, request.beforeWorkspaceId])
        const moving = state.splice(state.findIndex(workspace => workspace.id === request.workspaceId), 1)[0]
        assert.ok(moving)
        const at = request.beforeWorkspaceId === undefined
          ? state.length
          : state.findIndex(workspace => workspace.id === request.beforeWorkspaceId)
        state.splice(at, 0, moving)
        return { workspaceIds: state.map(workspace => workspace.id) }
      },
    },
    registry: {
      list: () => state,
    },
  }
}

test('the controller DSH Workspace group is created first, then idempotent and user changes are respected', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'portfolio-controller-group-'))
  try {
    const cwd = await realpath(directory)
    const fake = fakeDshWorkspaceServices(cwd, [
      { id: 'other', path: join(cwd, 'other'), title: 'Other Workspace' },
    ])

    const first = await syncPortfolioControllerDshWorkspace({
      sessionId: 'controller-session',
      cwd,
      controller: fake.controller,
      registry: fake.registry,
    })
    assert.equal(first, 'dsh-1')
    assert.equal(fake.state[0].id, 'dsh-1', 'first ensure places the group before the current first workspace')
    assert.equal(fake.state[0].title, PORTFOLIO_CONTROLLER_WORKSPACE_TITLE)
    assert.equal(PORTFOLIO_CONTROLLER_WORKSPACE_TITLE, 'SuperAgent Portfolio Control')
    assert.deepEqual(fake.state[0].sessionIds, ['controller-session'])
    assert.deepEqual(fake.calls.rename, [['dsh-1', 'SuperAgent Portfolio Control']])
    assert.deepEqual(fake.calls.insertBefore, [['dsh-1', 'other']])

    const second = await syncPortfolioControllerDshWorkspace({
      sessionId: 'controller-session',
      cwd,
      recordedWorkspaceId: first,
      controller: fake.controller,
      registry: fake.registry,
    })
    assert.equal(second, first)
    assert.equal(fake.calls.create, 1, 'repeated ensure reuses the recorded workspace')
    assert.deepEqual(fake.calls.rename, [['dsh-1', 'SuperAgent Portfolio Control']])
    assert.deepEqual(fake.calls.attach, [['dsh-1', 'controller-session']])
    assert.deepEqual(fake.calls.insertBefore, [['dsh-1', 'other']])

    // User renames the workspace: the next ensure must not rename it back.
    fake.state[0].title = 'My Controller Group'
    await syncPortfolioControllerDshWorkspace({
      sessionId: 'controller-session',
      cwd,
      recordedWorkspaceId: first,
      controller: fake.controller,
      registry: fake.registry,
    })
    assert.equal(fake.state[0].title, 'My Controller Group')

    // User drags another workspace above it: the next ensure must not reorder.
    fake.state.reverse()
    await syncPortfolioControllerDshWorkspace({
      sessionId: 'controller-session',
      cwd,
      recordedWorkspaceId: first,
      controller: fake.controller,
      registry: fake.registry,
    })
    assert.equal(fake.state[0].id, 'other')
    assert.deepEqual(fake.calls.insertBefore, [['dsh-1', 'other']])

    // User deletes the workspace: the next ensure recreates it, titled and first.
    fake.state.splice(fake.state.findIndex(workspace => workspace.id === first), 1)
    const recreated = await syncPortfolioControllerDshWorkspace({
      sessionId: 'controller-session',
      cwd,
      recordedWorkspaceId: first,
      controller: fake.controller,
      registry: fake.registry,
    })
    assert.notEqual(recreated, first)
    assert.equal(fake.state[0].id, recreated, 'a missing group is recreated first again')
    assert.equal(fake.state[0].title, PORTFOLIO_CONTROLLER_WORKSPACE_TITLE)
    assert.deepEqual(fake.state[0].sessionIds, ['controller-session'])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('an existing DSH Workspace at the controller cwd is reused without renaming its title', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'portfolio-controller-group-'))
  try {
    const cwd = await realpath(directory)
    const fake = fakeDshWorkspaceServices(cwd, [
      { id: 'other', path: join(cwd, 'other'), title: 'Other Workspace' },
      { id: 'user-workspace', path: cwd, title: 'My Own Workspace' },
    ])

    const workspaceId = await syncPortfolioControllerDshWorkspace({
      sessionId: 'controller-session',
      cwd,
      controller: fake.controller,
      registry: fake.registry,
    })
    assert.equal(workspaceId, 'user-workspace')
    assert.equal(fake.state[0].id, 'user-workspace', 'the reused group is placed first')
    assert.equal(fake.state[0].title, 'My Own Workspace', "someone else's title is never changed")
    assert.deepEqual(fake.calls.rename, [])
    assert.deepEqual(fake.calls.insertBefore, [['user-workspace', 'other']])
    assert.deepEqual(fake.calls.attach, [['user-workspace', 'controller-session']])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the controller DSH Workspace grouping is skipped when its services are unavailable', () => {
  const missing = { get: () => undefined }
  assert.equal(portfolioControllerDshWorkspaceServices(missing as never), undefined)
  const controller = { create: async () => undefined }
  assert.equal(
    portfolioControllerDshWorkspaceServices({ get: (name: string) => name === 'workspaceController' ? controller : undefined } as never),
    undefined,
  )
  assert.ok(portfolioControllerDshWorkspaceServices({
    get: () => controller,
  } as never))
})

test('dispatch_options skips archived features and cannot resolve their short ids', async () => {
  const root = await mkdtemp(join(tmpdir(), 'portfolio-controller-dispatch-archive-'))
  const previousController = portfolioControllerScopes.sessionId()
  try {
    for (const feature of ['alpha', 'beta']) {
      await mkdir(join(root, '.scratch', feature, 'issues'), { recursive: true })
      await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
    }
    await writeFile(
      join(root, '.scratch', 'alpha', '.archive.json'),
      `${JSON.stringify({ archivedAt: '2026-12-19T10:00:00.000Z', archivedBy: 'planning-session' })}\n`,
      'utf8',
    )
    const controller = { id: 'archive-dispatch-controller' } as unknown as Agent
    portfolioControllerScopes.set(String(controller.id))
    const operations = createPortfolioControllerOperations({} as Context, {
      workspace: {
        async list() {
          return {
            workspaces: [{
              root: await realpath(root),
              title: 'Dispatch Fixture',
              initEligible: false,
              origin: 'imported',
              registered: true,
            }],
          }
        },
      } as never,
      tasks: {
        async readiness(input: { workspace?: string; feature: string }) {
          return {
            workspace: input.workspace ?? '',
            feature: input.feature,
            tasks: [],
            ready: input.feature === 'beta' ? ['beta/01'] : [],
            ineligible: [],
          }
        },
      } as never,
      runs: {} as never,
    })

    const options = await operations.dispatchOptions({ agent: controller })
    assert.deepEqual(options.options.map(option => option.feature), ['beta'])
    assert.equal(options.options[0]?.ready, true)

    const resolved = await operations.dispatchOptions({
      agent: controller,
      shortIds: ['Dispatch Fixture.alpha', 'Dispatch Fixture.beta'],
    })
    assert.deepEqual(resolved.resolved.map(item => item.feature), ['beta'])
    assert.deepEqual(resolved.unresolved.map(item => item.shortId), ['Dispatch Fixture.alpha'])
    assert.equal(
      resolved.message.includes('alpha'),
      true,
      'the unresolved archived short id is reported, never resolved to a dispatchable option',
    )
  } finally {
    portfolioControllerScopes.set(previousController)
    await rm(root, { recursive: true, force: true })
  }
})

test('controller status names the one schedulability reason with the shared panel copy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'portfolio-controller-status-schedulability-'))
  const previousController = portfolioControllerScopes.sessionId()
  try {
    // A migrated feature: four pending tickets, no spec.md.
    await mkdir(join(root, '.scratch', 'demo', 'issues'), { recursive: true })
    const controller = { id: 'status-schedulability-controller' } as unknown as Agent
    portfolioControllerScopes.set(String(controller.id))
    const verdict = {
      feature: 'demo',
      schedulable: false as const,
      reason: 'spec-missing' as const,
      nextStep: 'write-spec' as const,
    }
    const operations = createPortfolioControllerOperations({} as Context, {
      workspace: {
        async list() {
          return {
            workspaces: [{
              root: await realpath(root),
              title: 'Status Fixture',
              initEligible: false,
              origin: 'imported',
              registered: true,
            }],
          }
        },
      } as never,
      tasks: {
        async readiness() {
          return { workspace: root, feature: 'demo', tasks: [], ready: [], ineligible: [] }
        },
      } as never,
      runs: {
        async status(input: { workspace: string; feature: string }) {
          return {
            workspace: input.workspace,
            feature: input.feature,
            taskSummaries: [],
            ready: [],
            running: [],
            review: [],
            unfinished: [],
            runTriggers: [],
            schedulability: verdict,
            message: `Feature ${input.feature}: 0 ready.`,
          }
        },
      } as never,
    })

    const status = await operations.status({ agent: controller })
    assert.equal(status.runs.length, 1)
    assert.deepEqual(status.runs[0]?.schedulability, verdict)
    // The controller message repeats the exact sentence the panel renders.
    assert.ok(
      status.message.includes(renderSchedulabilityLine(verdict, 'en')),
      `the status message names the reason with the shared copy: ${status.message}`,
    )
    assert.match(status.message, /workspace-to-spec/u)
  } finally {
    portfolioControllerScopes.set(previousController)
    await rm(root, { recursive: true, force: true })
  }
})

test('the requirement handoff is a compact non-user Host notification card, not the old relay message', () => {
  const notification = buildPortfolioHandoffNotification({
    workspace: '/ws/one',
    workspaceTitle: 'workspace-one',
    feature: 'demo',
    controllerSessionId: 'portfolio-controller',
    capturedAt: '2026-12-29T00:00:00.000Z',
  })
  assert.equal(notification.kind, PORTFOLIO_HANDOFF_NOTIFICATION_KIND)
  assert.equal(notification.action, PORTFOLIO_HANDOFF_ACTION)
  assert.equal(notification.disposition, 'actionable')
  assert.equal(notification.lane, 'controller-handoff:portfolio-controller')
  assert.equal(notification.feature, 'demo')
  assert.deepEqual(notification.actions, {
    ws: '/ws/one',
    wt: 'workspace-one',
    f: 'demo',
    by: 'domain-lead',
  }, 'only the fields batch_authorize needs are copied into the card')
  assert.deepEqual(notification.read, {
    t: 'superagent_portfolio',
    a: 'status',
    w: '/ws/one',
    f: 'demo',
  })
  assert.match(notification.next, /batch_authorize/u)
  assert.match(notification.next, /batch_open/u)
  assert.match(notification.preview, /workspace-one\.demo/u)

  const card = buildSessionNotificationCard(notification, new Date('2026-12-29T00:00:00.000Z'))
  assert.equal(card.k, PORTFOLIO_HANDOFF_NOTIFICATION_KIND)
  assert.equal(card.at, '2026-12-29T00:00:00.000Z')
  assert.ok(card.c >= card.p.length)
  const text = sessionNotificationText(card)
  assert.equal(text.split('\n').length, 1, 'the body is one compact JSON line')
  assert.equal(JSON.parse(text).a.ws, '/ws/one')

  // The delivered message is a non-user source message, so DSH renders the
  // Host notification card instead of a plain user bubble; the old relay line
  // and the old protocol payload are gone.
  const message = createSessionNotificationMessage(card, notification)
  assert.equal(message.source?.kind, SESSION_NOTIFICATION_SOURCE_KIND)
  assert.equal(message.source?.notification, PORTFOLIO_HANDOFF_NOTIFICATION_KIND)
  const body = message.content.map(block => (block.type === 'text' ? block.text : '')).join('')
  assert.equal(body.includes('SUPERAGENT_PANEL_RUN_REQUIREMENT'), false)
  assert.equal(body.startsWith('/workspace-dispatch '), false)
  assert.ok(body.startsWith('{'), 'the body is the compact card')
})

test('only the human command, the skill injection or the handoff card authorizes a batch', () => {
  assert.equal(isBatchInvocationEvidence({
    source: { kind: 'skill-invocation', name: 'workspace-dispatch' },
    content: [{ type: 'text', text: 'instructions' }],
  }), true)
  assert.equal(isBatchInvocationEvidence({
    source: { kind: 'user' },
    content: [{ type: 'text', text: '/workspace-dispatch workspace-one.demo' }],
  }), true)
  assert.equal(isBatchInvocationEvidence({
    source: { kind: SESSION_NOTIFICATION_SOURCE_KIND, notification: PORTFOLIO_HANDOFF_NOTIFICATION_KIND },
    content: [{ type: 'text', text: '{"v":1}' }],
  }), true)
  // Every other Host notification authorizes nothing, even with the same lane.
  assert.equal(isBatchInvocationEvidence({
    source: { kind: SESSION_NOTIFICATION_SOURCE_KIND, notification: 'SUPERAGENT_AUTO_SCHEDULE' },
    content: [{ type: 'text', text: '{"v":1}' }],
  }), false, 'the auto-schedule wake authorizes no batch')
  assert.equal(isBatchInvocationEvidence({
    source: { kind: SESSION_NOTIFICATION_SOURCE_KIND, notification: 'repair-wake' },
    content: [{ type: 'text', text: '{"v":1}' }],
  }), false)
  assert.equal(isBatchInvocationEvidence({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'please dispatch the requirement' }],
  }), false)
  assert.equal(isBatchInvocationEvidence({
    source: { kind: 'model' },
    content: [{ type: 'text', text: '/workspace-dispatch workspace-one.demo' }],
  }), false, 'a model-authored message is never human invocation evidence')
  assert.equal(isBatchInvocationEvidence({ source: undefined }), false)
})

test('a Domain Lead handoff keeps the original copy, version algorithm and queue key', () => {
  const domainLead = buildPortfolioHandoffNotification({
    workspace: '/ws/one',
    workspaceTitle: 'workspace-one',
    feature: 'demo',
    controllerSessionId: 'portfolio-controller',
    capturedAt: '2026-12-29T00:00:00.000Z',
  })
  assert.equal(domainLead.actions?.by, 'domain-lead')
  assert.equal(domainLead.decision, '/ws/one')
  assert.equal(domainLead.version, wakeupStateVersion([
    'handoff', '/ws/one', 'demo', 'portfolio-controller',
  ]))
  assert.equal(
    sessionNotificationKey(domainLead),
    ['controller-handoff:portfolio-controller', 'demo', 'authorize', '/ws/one'].join('\u0000'),
  )
  assert.equal(
    domainLead.preview,
    'Requirement handoff: workspace-one.demo of Workspace /ws/one — '
      + 'the Domain Lead handed this one requirement to the Portfolio Controller and issued no grant.',
  )
  assert.equal(
    domainLead.next,
    'Authorize exactly this pair now: superagent_portfolio '
      + '{"action":"batch_authorize","items":[{"workspace":"/ws/one","feature":"demo"}]}, '
      + 'then read its status row for the current planRequired list and open the batch with batch_open and the '
      + 'Task Packet plan built from that list. This card is the relayed human /workspace-dispatch invocation for '
      + 'this pair: authorize no other pair, never invent repositories, acceptance criteria, permissions or write '
      + 'boundaries, and never issue a grant outside the ordinary batch flow.',
  )
})

test('an authorization-card click has its own by, copy, version and queue key', () => {
  const shared = {
    workspace: '/ws/one',
    workspaceTitle: 'workspace-one',
    feature: 'demo',
    controllerSessionId: 'portfolio-controller',
    capturedAt: '2026-12-29T00:00:00.000Z',
  } as const
  const click = { decisionId: 'authorization-demo', version: 3, eventId: 'evt-click-1' }
  const domainLead = buildPortfolioHandoffNotification(shared)
  const notice = buildPortfolioHandoffNotification({ ...shared, click })

  assert.equal(notice.kind, PORTFOLIO_HANDOFF_NOTIFICATION_KIND)
  assert.equal(notice.action, PORTFOLIO_HANDOFF_ACTION)
  assert.equal(notice.disposition, 'actionable')
  assert.equal(notice.lane, 'controller-handoff:portfolio-controller')
  assert.equal(notice.feature, 'demo')
  assert.deepEqual(notice.actions, {
    ws: '/ws/one',
    wt: 'workspace-one',
    f: 'demo',
    by: 'human-authorization-card',
  })
  assert.deepEqual(notice.read, {
    t: 'superagent_portfolio',
    a: 'status',
    w: '/ws/one',
    f: 'demo',
  })
  assert.match(notice.preview, /authorization card/iu)
  assert.match(notice.preview, /human/iu)
  assert.match(notice.preview, /equivalent/iu)
  assert.match(notice.preview, /\/workspace-dispatch/u)
  assert.match(notice.preview, /workspace-one\.demo/u)
  const rendered = buildSessionNotificationCard(notice, new Date('2026-12-29T00:00:00.000Z'))
  assert.match(rendered.p, /authorization card/iu, 'the delivered preview keeps the source')
  assert.match(rendered.p, /\/workspace-dispatch/u, 'the delivered preview keeps the equivalence')
  assert.match(rendered.p, /workspace-one\.demo/u, 'the delivered preview keeps the pair')
  assert.match(notice.next, /human click on the authorization card/iu)
  assert.match(notice.next, /equivalent to the human sending \/workspace-dispatch/u)
  assert.match(notice.next, /superagent_portfolio status/u)
  assert.match(notice.next, /planRequired/u)
  assert.match(notice.next, /batch_authorize/u)
  assert.match(notice.next, /batch_open/u)
  assert.notEqual(notice.version, domainLead.version, 'the click never shares a version with the Domain Lead card')
  assert.notEqual(notice.decision, domainLead.decision, 'the click never shares the Domain Lead merge decision')
  assert.notEqual(sessionNotificationKey(notice), sessionNotificationKey(domainLead))

  const key = sessionNotificationKey(notice)
  assert.ok(key.includes(click.decisionId), 'the queue key names the decision id')
  assert.ok(key.includes(String(click.version)), 'the queue key names the decision version')
  assert.ok(key.includes(click.eventId), 'the queue key names the callback event id')

  const sameClick = buildPortfolioHandoffNotification({ ...shared, click })
  assert.equal(sameClick.version, notice.version, 'the same click identity is the same evidence')
  for (const otherClick of [
    { ...click, decisionId: 'authorization-other' },
    { ...click, version: click.version + 1 },
    { ...click, eventId: 'evt-click-2' },
  ]) {
    const other = buildPortfolioHandoffNotification({ ...shared, click: otherClick })
    assert.notEqual(other.version, notice.version, 'each changed click identity gets a new version')
    assert.notEqual(sessionNotificationKey(other), key, 'each changed click identity gets a new queue key')
  }
})

test('two authorization-card clicks and a Domain Lead handoff all queue without replacing each other', async () => {
  const shared = {
    workspace: '/ws/one',
    workspaceTitle: 'workspace-one',
    feature: 'demo',
    controllerSessionId: 'portfolio-controller',
  } as const
  const delivered: { target: { sessionId: string }; card: { ver: string; a: Record<string, unknown> } }[] = []
  const queue = new SessionNotificationQueue(
    delivery => { delivered.push(delivery) },
    () => new Date('2026-12-29T00:00:00.000Z'),
  )
  const target = { sessionId: 'portfolio-controller', kind: 'agent' as const }
  const first = queue.enqueue({
    target,
    notification: buildPortfolioHandoffNotification({
      ...shared,
      click: { decisionId: 'authorization-demo', version: 3, eventId: 'evt-click-1' },
    }),
  })
  const second = queue.enqueue({
    target,
    notification: buildPortfolioHandoffNotification({
      ...shared,
      click: { decisionId: 'authorization-demo', version: 3, eventId: 'evt-click-2' },
    }),
  })
  const domainLead = queue.enqueue({ target, notification: buildPortfolioHandoffNotification(shared) })

  assert.equal(first.queued, true)
  assert.equal(second.queued, true)
  assert.equal(domainLead.queued, true)
  assert.equal(first.replaced, undefined)
  assert.equal(second.replaced, undefined, 'a second click is not a replacement or a duplicate')
  assert.equal(domainLead.replaced, undefined, 'the click and the Domain Lead card never merge')
  assert.equal(new Set([first.key, second.key, domainLead.key]).size, 3)
  assert.equal(queue.size(), 3)

  const flushed = await queue.flush()
  assert.equal(flushed.delivered.length, 3)
  assert.equal(flushed.skipped.length, 0)
  assert.equal(delivered.length, 3)
  assert.equal(new Set(delivered.map(entry => entry.card.ver)).size, 3)
  assert.equal(delivered.filter(entry => entry.card.a.by === 'human-authorization-card').length, 2)
  assert.equal(delivered.filter(entry => entry.card.a.by === 'domain-lead').length, 1)
})

test('the authorization-card handoff entry delivers to the existing controller Session without writing records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'superagent-authorization-handoff-'))
  try {
    const messages: { source?: { kind?: unknown; notification?: unknown }; content?: readonly unknown[] }[] = []
    const resolved: string[] = []
    const forbidden = new Proxy({}, {
      get(_target, property) {
        throw new Error(`the authorization-card handoff entry must not touch the ${String(property)} operation`)
      },
    })
    const ctx = {
      sessionController: {
        async resolveAgent(sessionId: string) {
          resolved.push(sessionId)
          return {
            agent: {
              followup(message: (typeof messages)[number]) {
                messages.push(message)
              },
            },
          }
        },
      },
    } as unknown as Context
    const workspace = {
      async list() {
        return { workspaces: [{ root, title: 'workspace-one', registered: true }] }
      },
    } as never
    const operations = createPortfolioControllerOperations(ctx, {
      workspace,
      tasks: forbidden as never,
      runs: forbidden as never,
      store: forbidden as never,
      batches: forbidden as never,
      authorities: forbidden as never,
      runStore: forbidden as never,
      reviews: forbidden as never,
      repairRequests: forbidden as never,
    })
    const click = { decisionId: 'authorization-demo', version: 3, eventId: 'evt-click-1' }
    const result = await operations.handoffAuthorizationCardClick({
      workspace: root,
      feature: 'demo',
      controllerSessionId: 'portfolio-controller',
      ...click,
    })

    assert.equal(result.status, 'handed-to-controller')
    assert.equal(result.delivered, true)
    assert.match(result.message, /Delivered the human authorization-card handoff/u)
    assert.equal(result.workspace, root)
    assert.equal(result.workspaceTitle, 'workspace-one')
    assert.deepEqual(resolved, ['portfolio-controller'])
    assert.equal(messages.length, 1)
    const message = messages[0]!
    assert.equal(message.source?.kind, SESSION_NOTIFICATION_SOURCE_KIND)
    assert.equal(message.source?.notification, PORTFOLIO_HANDOFF_NOTIFICATION_KIND)
    assert.equal(isBatchInvocationEvidence(message), true,
      'the authorization-card source is still accepted as requirement-handoff evidence')

    const blocks = (message.content ?? []) as { type?: unknown; text?: unknown }[]
    const text = blocks
      .filter(block => block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text as string)
      .join('')
    const card = JSON.parse(text) as {
      k: string
      a: Record<string, unknown>
      r: Record<string, unknown>
      ver: string
      p: string
      n: string
    }
    assert.equal(card.k, PORTFOLIO_HANDOFF_NOTIFICATION_KIND)
    assert.equal(card.a.by, 'human-authorization-card')
    assert.deepEqual(card.r, { t: 'superagent_portfolio', a: 'status', w: root, f: 'demo' })
    assert.equal(card.ver, buildPortfolioHandoffNotification({
      workspace: root,
      workspaceTitle: 'workspace-one',
      feature: 'demo',
      controllerSessionId: 'portfolio-controller',
      click,
    }).version)
    assert.match(card.p, /authorization card/iu)
    assert.match(card.n, /\/workspace-dispatch/u)
    assert.deepEqual(await readdir(root), [], 'the click wrote no file under the Workspace')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the authorization-card handoff entry reports not-delivered for an unknown Workspace or a failed delivery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'superagent-authorization-handoff-fail-'))
  try {
    let resolveCalls = 0
    const forbidden = new Proxy({}, {
      get(_target, property) {
        throw new Error(`the authorization-card handoff entry must not touch the ${String(property)} operation`)
      },
    })
    const ctx = {
      sessionController: {
        async resolveAgent() {
          resolveCalls += 1
          return { error: new Error('session/not-found') }
        },
      },
    } as unknown as Context
    const workspace = {
      async list() {
        return { workspaces: [{ root, title: 'workspace-one', registered: true }] }
      },
    } as never
    const operations = createPortfolioControllerOperations(ctx, {
      workspace,
      tasks: forbidden as never,
      runs: forbidden as never,
      store: forbidden as never,
      batches: forbidden as never,
      authorities: forbidden as never,
      runStore: forbidden as never,
      reviews: forbidden as never,
      repairRequests: forbidden as never,
    })
    const click = { decisionId: 'authorization-demo', version: 3, eventId: 'evt-click-1' }

    const unknown = await operations.handoffAuthorizationCardClick({
      workspace: join(root, 'not-a-workspace'),
      feature: 'demo',
      controllerSessionId: 'portfolio-controller',
      ...click,
    })
    assert.equal(unknown.status, 'not-delivered')
    assert.equal(unknown.delivered, false)
    assert.match(unknown.message, /^Not delivered: workspace-not-found:/u)
    assert.equal(resolveCalls, 0, 'an unknown Workspace never resolves or creates a controller Session')

    const failed = await operations.handoffAuthorizationCardClick({
      workspace: root,
      feature: 'demo',
      controllerSessionId: 'portfolio-controller',
      ...click,
    })
    assert.equal(failed.status, 'not-delivered')
    assert.equal(failed.delivered, false)
    assert.match(failed.message, /^Not delivered: /u)
    assert.match(failed.message, /failed/u)
    assert.match(failed.message, /session\/not-found/u)
    assert.equal(resolveCalls, 1)
    assert.deepEqual(await readdir(root), [], 'a failed delivery wrote no file under the Workspace')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function seedArchiveReadFixture(): Promise<{
  root: string
  realRoot: string
  marker: string
}> {
  const root = await mkdtemp(join(tmpdir(), 'portfolio-controller-archive-reads-'))
  const marker = `${JSON.stringify({ archivedAt: '2026-12-19T10:00:00.000Z', archivedBy: 'planning-session' })}\n`
  // Active feature: live spec and tickets, no marker.
  for (const feature of ['active', 'legacy-archived', 'cold-archived']) {
    await mkdir(join(root, '.scratch', feature, 'issues'), { recursive: true })
    await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
    await writeFile(join(root, '.scratch', feature, 'issues', '01.md'), `# ${feature} ticket\n`, 'utf8')
  }
  // Legacy marker-only archive: the marker sits next to still-readable spec and tickets.
  await writeFile(join(root, '.scratch', 'legacy-archived', '.archive.json'), marker, 'utf8')
  // Modern compacted archive: spec and tickets moved to cold storage, marker stays live.
  const coldArchive = join(root, '.scratch', 'archive', 'cold-archived')
  await mkdir(coldArchive, { recursive: true })
  const { rename } = await import('node:fs/promises')
  await rename(
    join(root, '.scratch', 'cold-archived', 'issues'),
    join(coldArchive, 'issues'),
  )
  await rename(
    join(root, '.scratch', 'cold-archived', 'spec.md'),
    join(coldArchive, 'spec.md'),
  )
  await writeFile(join(root, '.scratch', 'cold-archived', '.archive.json'), marker, 'utf8')
  return { root, realRoot: await realpath(root), marker }
}

test('default portfolio status skips archived features before run reads while explicit feature reads stay available', async () => {
  const fixture = await seedArchiveReadFixture()
  const previousController = portfolioControllerScopes.sessionId()
  try {
    const controller = { id: 'archive-status-controller' } as unknown as Agent
    portfolioControllerScopes.set(String(controller.id))
    const statusCalls: string[] = []
    const operations = createPortfolioControllerOperations({} as Context, {
      workspace: {
        async list() {
          return {
            workspaces: [{
              root: fixture.realRoot,
              title: 'Archive Fixture',
              initEligible: false,
              origin: 'imported',
              registered: true,
            }],
          }
        },
      } as never,
      tasks: {} as never,
      runs: {
        async status(input: { workspace: string; feature: string }) {
          statusCalls.push(input.feature)
          return {
            workspace: input.workspace,
            feature: input.feature,
            taskSummaries: [],
            ready: [],
            running: [],
            review: [],
            unfinished: [],
            runTriggers: [],
            schedulability: {
              feature: input.feature,
              schedulable: true,
              reason: 'runnable',
              nextStep: 'dispatch',
            },
            message: `Feature ${input.feature} status.`,
          }
        },
      } as never,
    })

    const status = await operations.status({ agent: controller })
    assert.deepEqual(status.runs.map(row => row.feature), ['active'])
    assert.deepEqual(statusCalls, ['active'], 'archived features never reach run status')

    statusCalls.length = 0
    const legacy = await operations.status({ agent: controller, feature: 'legacy-archived' })
    assert.deepEqual(legacy.runs.map(row => row.feature), ['legacy-archived'])
    assert.deepEqual(statusCalls, ['legacy-archived'], 'explicit status reads keep covering a legacy archive')

    statusCalls.length = 0
    const cold = await operations.status({ agent: controller, feature: 'cold-archived' })
    assert.deepEqual(cold.runs.map(row => row.feature), ['cold-archived'])
    assert.deepEqual(statusCalls, ['cold-archived'], 'explicit status reads keep covering a compacted archive')
  } finally {
    portfolioControllerScopes.set(previousController)
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('runRequirement planning skips archived features and refuses an explicit archived request', async () => {
  const fixture = await seedArchiveReadFixture()
  const previousController = portfolioControllerScopes.sessionId()
  try {
    const domainLead = {
      id: 'archive-planning-domain-lead',
      session: { header: { id: 'archive-planning-domain-lead' } },
    } as unknown as Agent
    const readinessCalls: string[] = []
    const stateCalls: string[] = []
    const operations = createPortfolioControllerOperations({} as Context, {
      workspace: {
        async list() {
          return {
            workspaces: [{
              root: fixture.realRoot,
              title: 'Archive Fixture',
              initEligible: false,
              origin: 'imported',
              registered: true,
              planningSessionId: String(domainLead.id),
            }],
          }
        },
      } as never,
      tasks: {
        async readiness(input: { workspace: string; feature: string }) {
          readinessCalls.push(input.feature)
          return {
            workspace: input.workspace,
            feature: input.feature,
            tasks: [],
            ready: [`${input.feature}/01`],
            ineligible: [],
          }
        },
      } as never,
      runs: {} as never,
      featureStates: {
        async feature(input: { feature: string }) {
          stateCalls.push(input.feature)
          return {
            feature: input.feature,
            hasSpec: true,
            stage: 'ready',
            flags: [],
            counts: { total: 1, done: 0, blocked: 0, ready: 1 },
          }
        },
      } as never,
      // No controller Session can be created from this stub, so the active pair
      // is only listed by the planning read: it fails later at handoff creation.
      store: {
        async read() { return {} },
        async run() { throw new Error('no controller Session in this unit fixture') },
      } as never,
    })

    for (const archived of ['legacy-archived', 'cold-archived']) {
      await assert.rejects(
        operations.runRequirement({ agent: domainLead, feature: archived }),
        (error: { code?: string }) => error.code === 'requirement-not-found',
        `${archived} is not listed as a runnable requirement`,
      )
    }
    assert.deepEqual([...new Set(readinessCalls)], ['active'], 'archived features never load their tickets')
    assert.deepEqual([...new Set(stateCalls)], ['active'], 'archived features never load a feature-state projection')
    readinessCalls.length = 0
    stateCalls.length = 0

    await assert.rejects(
      operations.runRequirement({ agent: domainLead, feature: 'active' }),
      (error: { code?: string }) => error.code === 'requirement-handoff-failed',
      'the active feature is listed and fails only when the controller Session cannot be created',
    )
    assert.deepEqual(readinessCalls, ['active'])
    assert.deepEqual(stateCalls, ['active'])
  } finally {
    portfolioControllerScopes.set(previousController)
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('allReady batches only active features and never archived ones', async () => {
  const fixture = await seedArchiveReadFixture()
  const previousController = portfolioControllerScopes.sessionId()
  try {
    const controller = { id: 'archive-allready-controller' } as unknown as Agent
    portfolioControllerScopes.set(String(controller.id))
    const readinessCalls: string[] = []
    let batchState = { version: 1 as const, batches: {}, sessions: {} }
    const batches = {
      async read() { return structuredClone(batchState) },
      async run<T>(mutate: (state: typeof batchState) => Promise<T> | T): Promise<T> {
        const draft = structuredClone(batchState)
        const result = await mutate(draft)
        batchState = draft
        return result
      },
    }
    const ctx = {
      sessionQuery: {
        async readSession() {
          return {
            events: [{
              type: 'user/message',
              seq: 7,
              data: {
                source: { kind: 'user' },
                content: [{ type: 'text', text: '/workspace-dispatch all ready' }],
              },
            }],
          }
        },
      },
    } as unknown as Context
    const operations = createPortfolioControllerOperations(ctx, {
      workspace: {
        async list() {
          return {
            workspaces: [{
              root: fixture.realRoot,
              title: 'Archive Fixture',
              initEligible: false,
              origin: 'imported',
              registered: true,
            }],
          }
        },
      } as never,
      tasks: {
        async readiness(input: { workspace: string; feature: string }) {
          readinessCalls.push(input.feature)
          return {
            workspace: input.workspace,
            feature: input.feature,
            tasks: [],
            ready: [`${input.feature}/01`],
            ineligible: [],
          }
        },
      } as never,
      runs: {} as never,
      batches: batches as never,
    })

    const authorized = await operations.authorizeBatch({ agent: controller, allReady: true })
    assert.equal(authorized.batch.allReady, true)
    assert.deepEqual(
      authorized.batch.items.map(item => item.feature),
      ['active'],
      'the allReady batch names neither a legacy nor a compacted archived feature',
    )
    assert.deepEqual(readinessCalls, ['active'], 'archived features never load their tickets for allReady')
  } finally {
    portfolioControllerScopes.set(previousController)
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('need_you surfaces open major repair requests only for existing, unarchived features', async () => {
  const fixture = await seedArchiveReadFixture()
  const previousController = portfolioControllerScopes.sessionId()
  try {
    const controller = { id: 'archive-need-you-controller' } as unknown as Agent
    portfolioControllerScopes.set(String(controller.id))
    const request = (feature: string, id: string, extra: Record<string, unknown> = {}) => ({
      id,
      workspace: fixture.realRoot,
      feature,
      task: `${feature}/01`,
      kind: 'ticket',
      risk: 'major',
      status: 'open',
      phenomenon: `Phenomenon for ${feature}`,
      ...extra,
    })
    const majorRequests = [
      request('active', 'repair-active'),
      request('legacy-archived', 'repair-legacy'),
      request('cold-archived', 'repair-cold'),
      request('deleted-feature', 'repair-deleted'),
      request('active', 'repair-active-routine', { task: 'active/02', risk: 'routine' }),
      request('active', 'repair-active-settled', { task: 'active/03', status: 'accepted' }),
    ]
    const ledger = {
      version: 1 as const,
      requests: Object.fromEntries(majorRequests.map(row => [row.id, row])),
    }
    const ledgerBefore = JSON.stringify(ledger)
    const operations = createPortfolioControllerOperations({} as Context, {
      workspace: {
        async list() {
          return {
            workspaces: [{
              root: fixture.realRoot,
              title: 'Archive Fixture',
              initEligible: false,
              origin: 'imported',
              registered: true,
            }],
          }
        },
      } as never,
      tasks: {
        async needYou() { return { tasks: [], warnings: [] } },
      } as never,
      runs: {} as never,
      repairRequests: { async read() { return ledger } } as never,
    })

    const result = await operations.needYou({ agent: controller, workspace: fixture.realRoot })
    const approvalRows = result.tasks.filter(row => row.source === 'repair-request')
    assert.deepEqual(approvalRows.map(row => row.id), ['repair-active'])
    assert.equal(approvalRows[0]?.execution, 'needs-approval')
    assert.equal(approvalRows[0]?.approvalRequired, true)
    assert.match(result.message, /1 open major repair request/u)
    assert.equal(JSON.stringify(ledger), ledgerBefore, 'reading need_you never rewrites the ledger history')
    assert.equal(Object.keys(ledger.requests).length, majorRequests.length,
      'archived and deleted feature records remain in the ledger')
  } finally {
    portfolioControllerScopes.set(previousController)
    await rm(fixture.root, { recursive: true, force: true })
  }
})
