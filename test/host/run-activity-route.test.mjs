import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, snapshotDirectory } from './helpers/workspace-fixture.mjs'

const TOOL = 'superagent_workspace'
const STATE_DIR = 'dsh-superagent-workbench'
const WEBSERVER_PATCH = `- insert:
    - id: webserver
      name: '@deepseek-ai/dsh-host-webserver'
      config:
        host: 127.0.0.1
        port: 0
`

let host
let ctx
let pluginModule
let adapterDispose
const handles = []

before(async () => {
  host = await openRealHost({ extraPatch: WEBSERVER_PATCH })
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  // create binds a fresh Domain Lead whose queued handover prompt runs the
  // profile's fake model.
  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  class ScriptedAdapter extends LlmAdapter {
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'acknowledged' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'acknowledged' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  adapterDispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
  await waitForRoute()
})

after(async () => {
  adapterDispose?.()
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

async function newAgent(sessionId, cwd) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

function readUrl(query, path = pluginModule.WORKSPACE_PANEL_READ_PATH) {
  const url = new URL(`http://webserver${path}`)
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, value)
  }
  return url.toString()
}

async function readRoute(query, options = {}) {
  const response = await ctx.webServer.readResource(
    new Request(readUrl(query, options.path ?? pluginModule.WORKSPACE_PANEL_READ_PATH), {
      method: options.method ?? 'GET',
    }),
    ctx.connection.browserPeer,
  )
  const text = await response.text()
  let value
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  return { response, status: response.status, text, value }
}

async function waitForRoute() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await readRoute({ sessionId: 'route-ready-probe', action: 'overview' })
    if (result.response.headers.get('content-type')?.includes('application/json') === true) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('the Superagent Workbench read route was not registered')
}

function ticket(number, title, execution) {
  return `# ${number}: ${title}

**What to build:** Exercise the run activity projection.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** ${execution}
**Worker:** none
**Reports:** none
`
}

async function writeFeature(root, feature, tickets) {
  const directory = join(root, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
  for (const item of tickets) {
    await writeFile(
      join(directory, `${item.number}-task.md`),
      ticket(item.number, item.title, item.execution),
      'utf8',
    )
  }
}

async function writeJsonState(name, value) {
  const directory = join(host.home, 'data', STATE_DIR)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, name), JSON.stringify(value, null, 2), 'utf8')
}

function progress(pending, activity) {
  return {
    dispatchedTaskIds: [],
    completedTaskIds: [],
    stoppedTaskIds: [],
    contextRecordIds: [],
    warnings: [],
    tasks: {},
    attempts: {},
    launched: [],
    closeoutRepos: [],
    pending,
    verificationTaskIds: [],
    closeoutVerifiedRepos: [],
    ...(activity === undefined ? {} : { activity }),
    wokenRequestIds: [],
  }
}

test('the activity read projects this Session\'s runs with the shared state projection, ticket rows, and the real suspension wait', async () => {
  const base = await freshDir('run-activity-route')
  const root = join(base, 'run-activity')
  const initiator = await newAgent('run-activity-agent', base)
  const created = await callTool(ctx, initiator, TOOL, {
    action: 'create',
    path: root,
    title: 'Run Activity Workspace',
  })
  assert.equal(created.isError, false, created.text)
  const agent = ctx.agents.get(created.result.value.workspace.planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  const canonical = await realpath(root)

  await writeFeature(root, 'demo', [
    { number: '01', title: 'Ticket waiting on integration', execution: 'review' },
    { number: '02', title: 'Ready pending ticket', execution: 'pending' },
  ])
  await writeFeature(root, 'reviewing', [
    { number: '01', title: 'Every ticket done', execution: 'done' },
  ])
  await writeFeature(root, 'someone-else', [
    { number: '01', title: 'Other session ticket', execution: 'pending' },
  ])

  const now = new Date().toISOString()
  const queueStartedAt = new Date(Date.now() - 7_000).toISOString()
  const verifyStartedAt = new Date(Date.now() - 4_000).toISOString()
  const verifyTail = '✓ 400 tests passed\n✓ 512 tests passed, 0 failed'
  const verifyLogPath = '.scratch/demo/verifications/01-2026-12-28T09-00-00-000Z.log'
  const progressActivity = [
    {
      at: queueStartedAt,
      requestId: 'request-integrate',
      phase: 'preparing',
      kind: 'integrate',
      task: '01',
      text: '[queue] integrate 01 → preparing · 0s elapsed',
    },
    {
      at: now,
      requestId: 'request-integrate',
      phase: 'verifying',
      kind: 'integrate',
      task: '01',
      detail: 'pnpm check',
      text: '[queue] integrate 01 → verifying (pnpm check) · 7s elapsed',
    },
    {
      at: now,
      requestId: 'request-integrate',
      phase: 'verifying',
      task: '01',
      output: '✓ 512 tests passed',
      text: '[queue] 01 output: ✓ 512 tests passed · 7s elapsed',
    },
  ]
  const reviewingActivity = Array.from({ length: 42 }, (_, index) => ({
    at: now,
    requestId: 'request-review',
    phase: 'reviewing',
    text: `[queue] review line ${index}`,
  }))
  // Deliberately older than "reviewing": the run list is newest-updated first,
  // not alphabetical by feature.
  const demoUpdatedAt = new Date(Date.now() - 10_000).toISOString()

  const records = {
    // The bound Domain Lead's delegated run: owner is the orchestrator Session.
    [`${canonical}\u0000demo`]: {
      workspace: canonical,
      feature: 'demo',
      planningSessionId: agent.id,
      owner: 'orchestrator-activity-session',
      grantId: 'grant-activity-1',
      status: 'waiting-integration',
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: demoUpdatedAt,
      maxConcurrent: 1,
      tasks: {},
      progress: progress([
        { requestId: 'request-integrate', purpose: 'integrate', taskId: '01' },
        { requestId: 'request-verify', purpose: 'closeout', taskId: '01', repos: ['repo-a'], closeout: true },
        { requestId: 'request-queue-missing', purpose: 'verify', taskId: '02' },
        { requestId: 'request-queued', purpose: 'integrate', taskId: '02' },
      ], progressActivity),
    },
    // Waiting for the overall review: no queue request exists for this wait.
    [`${canonical}\u0000reviewing`]: {
      workspace: canonical,
      feature: 'reviewing',
      planningSessionId: agent.id,
      owner: agent.id,
      grantId: 'grant-activity-2',
      status: 'waiting-review',
      startedAt: new Date(Date.now() - 30_000).toISOString(),
      updatedAt: now,
      maxConcurrent: 1,
      tasks: {},
      progress: progress([], [
        ...reviewingActivity,
        { at: now, requestId: 'request-review', phase: 'reviewing' },
      ]),
    },
    // Another Session's run in the same Workspace: never shown.
    [`${canonical}\u0000someone-else`]: {
      workspace: canonical,
      feature: 'someone-else',
      planningSessionId: 'someone-else-session',
      owner: 'someone-else-session',
      grantId: 'grant-activity-other',
      status: 'running',
      startedAt: now,
      updatedAt: now,
      maxConcurrent: 1,
      tasks: {},
      progress: progress([]),
    },
    // The same Session's feature name in another Workspace: never shown.
    ['/elsewhere/run-activity\u0000demo']: {
      workspace: '/elsewhere/run-activity',
      feature: 'demo',
      planningSessionId: agent.id,
      owner: agent.id,
      grantId: 'grant-activity-elsewhere',
      status: 'running',
      startedAt: now,
      updatedAt: now,
      maxConcurrent: 1,
      tasks: {},
      progress: progress([]),
    },
  }
  await writeJsonState('runs.json', { version: 1, sessions: {}, runs: records, leases: {} })
  await writeJsonState('integration-queue.json', {
    version: 1,
    workspaces: {
      [canonical]: {
        requests: [{
          id: 'request-integrate',
          kind: 'integrate',
          workspace: canonical,
          feature: 'demo',
          task: '01',
          submitter: agent.id,
          status: 'running',
          attempts: 1,
          result: null,
          createdAt: queueStartedAt,
          updatedAt: now,
          startedAt: queueStartedAt,
          phase: 'verifying',
          phaseAt: now,
          detail: 'pnpm check',
          heartbeatAt: now,
          outputTail: '✓ 100 tests passed\n✓ 512 tests passed, 0 failed',
        }, {
          id: 'request-verify',
          kind: 'verify',
          workspace: canonical,
          feature: 'demo',
          task: '01',
          submitter: agent.id,
          status: 'running',
          attempts: 1,
          result: null,
          closeout: true,
          createdAt: verifyStartedAt,
          updatedAt: now,
          startedAt: verifyStartedAt,
          phase: 'verifying',
          phaseAt: now,
          detail: 'pnpm check',
          heartbeatAt: now,
          outputTail: verifyTail,
        }, {
          id: 'request-queued',
          kind: 'integrate',
          workspace: canonical,
          feature: 'demo',
          task: '02',
          submitter: agent.id,
          status: 'queued',
          attempts: 0,
          result: null,
          createdAt: now,
          updatedAt: now,
        }],
      },
    },
  })

  const workspaceBefore = await snapshotDirectory(root)
  const dataBefore = await snapshotDirectory(join(host.home, 'data', STATE_DIR))
  const eventCountBefore = (await agent.session.readEvents()).length
  const turnStartsBefore = (await agent.session.readEvents()).filter(event => event.type === 'turn/start').length

  const stateRoute = await readRoute({ sessionId: agent.id, action: 'state' })
  assert.equal(stateRoute.status, 200, stateRoute.text)
  const projectionDemo = stateRoute.value.features.find(feature => feature.feature === 'demo')
  const projectionReviewing = stateRoute.value.features.find(feature => feature.feature === 'reviewing')
  assert.ok(projectionDemo)
  assert.equal(projectionDemo.stage, 'waiting')
  assert.equal(projectionReviewing.stage, 'unreviewed')

  const route = await readRoute({ sessionId: agent.id, action: 'activity' })
  assert.equal(route.status, 200, route.text)
  assert.equal(route.value.workspace, canonical)
  assert.equal(route.value.sessionId, agent.id)
  assert.equal(route.value.runs.length, 2, 'only this Session\'s runs in the bound Workspace, one item per run')
  assert.deepEqual(
    route.value.runs.map(run => run.feature),
    ['reviewing', 'demo'],
    'the run list stays newest-updated first (reviewing is newer than demo)',
  )

  const demo = route.value.runs.find(run => run.feature === 'demo')
  assert.ok(demo)
  assert.equal(demo.id, 'run:demo')
  assert.equal(demo.orchestrator, 'orchestrator-activity-session')
  assert.equal(demo.runStatus, 'waiting-integration')
  assert.equal(demo.status, 'waiting', 'waiting-integration maps to waiting, never to done')
  assert.notEqual(demo.status, 'done')
  assert.deepEqual(demo.state, projectionDemo, 'stage, flags and counts are the shared feature-state projection unchanged')
  assert.deepEqual(demo.waiting, {
    reason: 'waiting-integration',
    requests: [
      {
        requestId: 'request-integrate',
        kind: 'integrate',
        task: '01',
        status: 'running',
        startedAt: queueStartedAt,
        phase: 'verifying',
        detail: 'pnpm check',
        heartbeatAt: now,
        outputTail: '✓ 100 tests passed\n✓ 512 tests passed, 0 failed',
      },
      // A verify request carries its own start time and bounded live output
      // tail (the queue bounds it to the trailing outputTailLines lines).
      {
        requestId: 'request-verify',
        kind: 'verify',
        task: '01',
        status: 'running',
        startedAt: verifyStartedAt,
        phase: 'verifying',
        detail: 'pnpm check',
        heartbeatAt: now,
        outputTail: verifyTail,
      },
      // The queue record no longer exists: the pending entry is still the
      // real wait object, with its own purpose and taskId and no invented time.
      {
        requestId: 'request-queue-missing',
        kind: 'verify',
        task: '02',
      },
      // A queued request carries its real 1-based position (the running
      // request is first in the integration lane).
      {
        requestId: 'request-queued',
        kind: 'integrate',
        task: '02',
        status: 'queued',
        position: 2,
      },
    ],
  })

  assert.equal(demo.verification?.requestId, 'request-verify',
    'the run carries the newest verify request so its progress survives the wait ending')
  assert.equal(demo.verification.startedAt, verifyStartedAt)
  assert.equal(demo.verification.outputTail, verifyTail, 'the verify projection carries the bounded live tail')
  assert.equal(demo.verification.status, 'running')

  assert.deepEqual(
    demo.activity,
    progressActivity,
    'the run record progress.activity reaches the panel read unchanged, including stage changes, output lines and their structured display fields',
  )
  assert.equal(demo.activity.length, 3)

  assert.equal(demo.tickets.length, 2)
  assert.deepEqual(demo.tickets, [
    {
      id: 'demo/02',
      number: '02',
      title: 'Ready pending ticket',
      execution: 'pending',
      stage: 'idle',
      state: 'inactive',
    },
    {
      id: 'demo/01',
      number: '01',
      title: 'Ticket waiting on integration',
      execution: 'review',
      stage: 'working',
      state: 'waiting',
    },
  ], 'the run ticket rows are newest first: the highest ticket number on top')
  assert.equal('worker' in demo.tickets[0], false, 'ticket rows never carry a Worker name')

  const reviewing = route.value.runs.find(run => run.feature === 'reviewing')
  assert.ok(reviewing)
  assert.equal(reviewing.runStatus, 'waiting-review')
  assert.equal(reviewing.status, 'waiting')
  assert.deepEqual(reviewing.waiting, { reason: 'waiting-review', requests: [] })
  assert.equal(reviewing.activity.length, 40, 'the reader keeps the existing bound of the newest 40 entries')
  assert.equal(reviewing.activity[0].text, '[queue] review line 2')
  assert.equal(reviewing.activity.at(-1).text, '[queue] review line 41')
  assert.equal(reviewing.activity.every(entry => typeof entry.text === 'string'), true, 'a damaged entry is skipped, not rendered')
  assert.deepEqual(reviewing.state, projectionReviewing)
  assert.deepEqual(reviewing.tickets, [{
    id: 'reviewing/01',
    number: '01',
    title: 'Every ticket done',
    execution: 'done',
    stage: 'ended',
    state: 'done',
  }])

  // A second read is stable and writes nothing: no file bytes, no Session event.
  const again = await readRoute({ sessionId: agent.id, action: 'activity' })
  assert.equal(again.status, 200, again.text)
  assert.deepEqual(again.value, route.value)
  assert.deepEqual(await snapshotDirectory(root), workspaceBefore, 'no Workspace file changed and none was added')
  assert.deepEqual(
    await snapshotDirectory(join(host.home, 'data', STATE_DIR)),
    dataBefore,
    'no run/queue/state file changed and none was added',
  )
  assert.equal((await agent.session.readEvents()).length, eventCountBefore, 'the activity read logs no events')
  assert.equal(
    (await agent.session.readEvents()).filter(event => event.type === 'turn/start').length,
    turnStartsBefore,
    'the waiting-progress fallback read never starts a turn',
  )
  assert.equal(
    (await agent.session.readEvents()).filter(event => event.type === 'command/run').length,
    0,
    'the activity read never logs a panel command',
  )

  // A settled verify request keeps its outcome, duration and full log path on
  // the waiting projection, and the newest-verification pointer on the run.
  await writeJsonState('integration-queue.json', {
    version: 1,
    workspaces: {
      [canonical]: {
        requests: [{
          id: 'request-integrate',
          kind: 'integrate',
          workspace: canonical,
          feature: 'demo',
          task: '01',
          submitter: agent.id,
          status: 'running',
          attempts: 1,
          result: null,
          createdAt: queueStartedAt,
          updatedAt: now,
          startedAt: queueStartedAt,
          phase: 'verifying',
          phaseAt: now,
          detail: 'pnpm check',
          heartbeatAt: now,
        }, {
          id: 'request-verify',
          kind: 'verify',
          workspace: canonical,
          feature: 'demo',
          task: '01',
          submitter: agent.id,
          status: 'done',
          attempts: 1,
          closeout: true,
          result: {
            outcome: 'passed',
            message: 'Post-integration verification passed for demo/01.',
            payload: {
              outcome: 'passed',
              message: 'Post-integration verification passed for demo/01.',
              verification: [],
              unresolved: [],
              repos: [{
                repo: 'repo-a',
                requirementPath: canonical,
                status: 'passed',
                command: 'pnpm check',
                durationMs: 83_000,
                exitCode: 0,
                summary: 'all checks passed',
                logPath: verifyLogPath,
              }],
            },
          },
          createdAt: verifyStartedAt,
          updatedAt: now,
          startedAt: verifyStartedAt,
          finishedAt: now,
          phase: 'done',
          heartbeatAt: now,
          outputTail: verifyTail,
        }],
      },
    },
  })
  const settled = await readRoute({ sessionId: agent.id, action: 'activity' })
  assert.equal(settled.status, 200, settled.text)
  const settledDemo = settled.value.runs.find(run => run.feature === 'demo')
  assert.ok(settledDemo)
  const settledVerify = settledDemo.waiting.requests.find(request => request.requestId === 'request-verify')
  assert.ok(settledVerify)
  assert.equal(settledVerify.status, 'done')
  assert.equal(settledVerify.outcome, 'passed', 'the terminal outcome reaches the waiting projection')
  assert.equal(settledVerify.durationMs, 83_000, 'the command duration reaches the waiting projection')
  assert.equal(settledVerify.logPath, verifyLogPath, 'the complete log path reaches the waiting projection')
  assert.deepEqual(settledVerify.logPaths, [verifyLogPath])
  assert.match(settledVerify.summary, /Post-integration verification passed for demo\/01\./)
  assert.equal(settledVerify.outputTail, verifyTail)
  assert.equal(settledDemo.verification.requestId, 'request-verify')
  assert.equal(settledDemo.verification.outcome, 'passed')
  assert.equal(settledDemo.verification.durationMs, 83_000)
  assert.equal(settledDemo.verification.logPath, verifyLogPath)

  // A damaged queue file degrades: the run row and its ticket rows survive,
  // the wait keeps the pending ids, and the read does not throw.
  await writeFile(join(host.home, 'data', STATE_DIR, 'integration-queue.json'), '{not json', 'utf8')
  const degraded = await readRoute({ sessionId: agent.id, action: 'activity' })
  assert.equal(degraded.status, 200, degraded.text)
  const degradedDemo = degraded.value.runs.find(run => run.feature === 'demo')
  assert.ok(degradedDemo, 'the run row is still projected without queue data')
  assert.equal(degradedDemo.runStatus, 'waiting-integration')
  assert.deepEqual(degradedDemo.waiting.requests, [
    { requestId: 'request-integrate', kind: 'integrate', task: '01' },
    { requestId: 'request-verify', kind: 'closeout', task: '01' },
    { requestId: 'request-queue-missing', kind: 'verify', task: '02' },
    { requestId: 'request-queued', kind: 'integrate', task: '02' },
  ], 'the pending entries still name the wait, without invented queue facts')
  assert.equal(degradedDemo.verification, undefined, 'no queue record means no invented verification result')
})

test('the activity read keeps the read-route admission and rejects malformed queries and non-Domain Leads', async () => {
  const base = await freshDir('run-activity-validation')
  const root = join(base, 'run-activity-validation')
  await mkdir(root, { recursive: true })
  const initiator = await newAgent('run-activity-validation-agent', base)
  const created = await callTool(ctx, initiator, TOOL, {
    action: 'create',
    path: root,
    title: 'Run Activity Validation Workspace',
  })
  assert.equal(created.isError, false, created.text)
  const agent = ctx.agents.get(created.result.value.workspace.planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  const canonical = await realpath(root)

  const missingSession = await readRoute({ action: 'activity' })
  assert.equal(missingSession.status, 400)
  assert.equal(missingSession.value.error.code, 'invalid-request')

  const notLive = await readRoute({ sessionId: 'run-activity-missing-agent', action: 'activity' })
  assert.equal(notLive.status, 404)
  assert.equal(notLive.value.error.code, 'session-not-live')
  assert.equal(ctx.agents.get('run-activity-missing-agent'), undefined, 'the read never creates an Agent')

  const withPath = await readRoute({ sessionId: agent.id, action: 'activity', path: root })
  assert.equal(withPath.status, 400)
  assert.equal(withPath.value.error.code, 'invalid-request')
  assert.match(withPath.value.error.message, /activity read accepts no path/)

  const unknownField = await readRoute({ sessionId: agent.id, action: 'activity', feature: 'demo' })
  assert.equal(unknownField.status, 400)
  assert.match(unknownField.value.error.message, /activity read accepts no workspace, feature, chatId, or threadId/)

  const unbound = await newAgent('run-activity-unbound-agent', base)
  const unboundRoute = await readRoute({ sessionId: unbound.id, action: 'activity' })
  assert.equal(unboundRoute.status, 404)
  assert.equal(unboundRoute.value.error.code, 'workspace-not-found')

  const outsider = await newAgent('run-activity-outsider-agent', canonical)
  const outsiderRoute = await readRoute({ sessionId: outsider.id, action: 'activity' })
  assert.equal(outsiderRoute.status, 403)
  assert.equal(outsiderRoute.value.error.code, 'not-main-session')

  // An empty activity read (a bound Domain Lead with no run record) is a
  // valid 200 with an empty run list, not an error.
  const empty = await readRoute({ sessionId: agent.id, action: 'activity' })
  assert.equal(empty.status, 200, empty.text)
  assert.deepEqual(empty.value, { workspace: canonical, sessionId: agent.id, runs: [] })
})
