import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  PORTFOLIO_CONTROLLER_ACTIONS,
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
  buildSessionNotificationCard,
  createSessionNotificationMessage,
  sessionNotificationText,
} from '../src/session-notifications.js'
import { resolvePlanEntries } from '../src/workspace-run/plan.js'
import { FEISHU_SEND_TOOL_NAME } from '../src/notification-transport.js'
import { renderSchedulabilityLine } from '../src/feature-schedulability.js'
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
