/**
 * Real Host acceptance for planning-repair-channel/06: after the planning
 * Session settles a repair request, the Host sends the Portfolio Controller
 * Session one short reverse notification. The test boots the real DSH Host,
 * the real Workspace binding, the real repair ledger and the real
 * `sessionController.prompt` path — no fake Host and no fake Task scan.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
  createWorkbenchWorkspace,
  snapshotDirectory,
} from './helpers/workspace-fixture.mjs'
import { emitText } from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const REPAIR_TOOL = 'superagent_repair'
const PORTFOLIO_TOOL = 'superagent_portfolio'
const NOTIFY_MARKER = 'SUPERAGENT_REPAIR_SETTLED'
const NOTIFY_REQUEST_PREFIX = 'SUPERAGENT_REPAIR_SETTLED_REQUEST '

let host
let ctx
let controllerSessionId
let adapterDispose
const handles = []

function messageText(options) {
  return (options.messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
}

async function newAgent(sessionId, cwd) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

async function waitFor(predicate, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function createBoundWorkspace(label) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, { title: `${label} workbench` })
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), agent }
}

async function ensureController() {
  if (controllerSessionId !== undefined) return ctx.agents.get(controllerSessionId)
  const anchorBase = await freshDir('notify-controller-anchor')
  const anchor = await newAgent('notify-controller-anchor-main', anchorBase)
  const first = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(first.ok, true, first.text)
  controllerSessionId = first.value.sessionId
  await waitIdle(ctx.agents.get(controllerSessionId))
  return ctx.agents.get(controllerSessionId)
}

function repairArgs(workspace, overrides = {}) {
  return {
    action: 'requestRepair',
    workspace,
    feature: 'demo',
    task: 'demo/01',
    kind: 'ticket',
    risk: 'routine',
    phenomenon: 'The ticket acceptance contradicts the spec.',
    evidence: '.scratch/demo/issues/01.md line 12',
    suggestion: 'Reconcile the acceptance with the spec before dispatch.',
    ...overrides,
  }
}

function eventText(event) {
  const content = event.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block?.type === 'text').map(block => block.text).join('')
}

/** Every reverse settlement notification in the controller's durable Session log. */
async function notificationEvents() {
  const snapshot = await ctx.sessionQuery.readSession(controllerSessionId)
  return snapshot.events
    .filter(event => event.type === 'user/message' && eventText(event).includes(NOTIFY_MARKER))
    .map(event => eventText(event))
}

async function notificationsFor(requestId) {
  const events = await notificationEvents()
  return events.filter(event => event.includes(NOTIFY_REQUEST_PREFIX)
    && event.split('\n').some(line => line.startsWith(NOTIFY_REQUEST_PREFIX)
      && JSON.parse(line.slice(NOTIFY_REQUEST_PREFIX.length)).requestId === requestId))
}

function notificationPayload(text) {
  const line = text.split('\n').find(row => row.startsWith(NOTIFY_REQUEST_PREFIX))
  assert.ok(line !== undefined, `no notification JSON line in: ${text}`)
  return JSON.parse(line.slice(NOTIFY_REQUEST_PREFIX.length))
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

const dataDirectory = () => join(host.home, 'data', 'dsh-superagent-workbench')
const ledgerPath = () => join(dataDirectory(), 'repair-requests.json')
const journalPath = () => join(dataDirectory(), 'repair-settle-notifications.json')
const controllerPath = () => join(dataDirectory(), 'portfolio-controller.json')

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'session-title') {
        yield* emitText('title')
        return
      }
      yield* emitText('acknowledged')
    }
  }
  adapterDispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
})

after(async () => {
  adapterDispose?.()
  for (const handle of handles.reverse()) {
    try {
      await handle.dispose()
    } catch {
      // Best-effort teardown of the test Sessions.
    }
  }
  await host?.close()
})

test('settling a repair request notifies the controller once with requestId, feature/task, status and resolution', async () => {
  const { workspace, agent } = await createBoundWorkspace('notify-one')
  await mkdir(join(workspace, '.scratch', 'demo', 'issues'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'demo', 'spec.md'), '# demo spec\n\nBuild the widget.\n', 'utf8')
  const controller = await ensureController()

  const recorded = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace))
  assert.equal(recorded.isError, false, recorded.text)
  const requestId = recorded.result.value.request.id
  assert.equal(recorded.result.value.request.status, 'open')

  const settled = await callTool(ctx, agent, REPAIR_TOOL, {
    action: 'settle',
    requestId,
    status: 'accepted',
    resolution: 'Applied the acceptance fix.',
    reference: 'commit abc123',
  })
  assert.equal(settled.isError, false, settled.text)
  assert.match(settled.text, new RegExp(`Settled repair request ${requestId} as accepted`, 'u'))

  // The ledger is terminal and the controller gets one reverse notification
  // through the real sessionController.prompt path.
  const ledger = await readJson(ledgerPath())
  assert.equal(ledger.requests[requestId].status, 'accepted')
  assert.equal(ledger.requests[requestId].resolution, 'Applied the acceptance fix.')
  assert.equal(ledger.requests[requestId].reference, 'commit abc123')

  await waitFor(async () => (await notificationsFor(requestId)).length === 1, 'the controller settlement notification')
  const notifications = await notificationsFor(requestId)
  assert.equal(notifications.length, 1, 'the controller is notified exactly once')
  const text = notifications[0]
  assert.equal(text.split('\n')[0], NOTIFY_MARKER, 'the notification starts with the reverse-notification marker')
  const payload = notificationPayload(text)
  assert.equal(payload.requestId, requestId)
  assert.equal(payload.workspace, workspace)
  assert.equal(payload.feature, 'demo')
  assert.equal(payload.task, 'demo/01')
  assert.equal(payload.status, 'accepted')
  assert.equal(payload.resolution, 'Applied the acceptance fix.')
  assert.equal(payload.reference, 'commit abc123')
  assert.match(text, /Repair request .* for demo \/ demo\/01 was settled as accepted/u)
  assert.match(text, /Resolution: Applied the acceptance fix\./u)
  assert.match(text, /Reference: commit abc123/u)

  // A repeated settle of the same terminal state is refused and does not
  // notify again; a terminal-state conversion is refused the same way.
  const repeated = await callTool(ctx, agent, REPAIR_TOOL, {
    action: 'settle',
    requestId,
    status: 'accepted',
    resolution: 'Try again.',
  })
  assert.equal(repeated.isError, true, repeated.text)
  assert.match(repeated.text, /already accepted/u)
  const conversion = await callTool(ctx, agent, REPAIR_TOOL, {
    action: 'settle',
    requestId,
    status: 'rejected',
    resolution: 'Try to convert.',
  })
  assert.equal(conversion.isError, true, conversion.text)
  assert.match(conversion.text, /already accepted/u)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal((await notificationsFor(requestId)).length, 1, 'repeated settle never re-notifies')

  const journal = await readJson(journalPath())
  const entry = journal.notifications[`${requestId}:accepted`]
  assert.ok(entry, 'the notification journal records the delivered terminal state')
  assert.equal(entry.attempts, 1)
  assert.equal(typeof entry.notifiedAt, 'string')
})

test('the controller can read the repair ledger read-only and still cannot settle', async () => {
  const { workspace, agent } = await createBoundWorkspace('notify-read')
  await mkdir(join(workspace, '.scratch', 'demo', 'issues'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'demo', 'spec.md'), '# demo spec\n\nBuild the widget.\n', 'utf8')
  const controller = await ensureController()
  const recorded = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, { task: 'demo/05' }))
  assert.equal(recorded.isError, false, recorded.text)
  const requestId = recorded.result.value.request.id
  const settled = await callTool(ctx, agent, REPAIR_TOOL, {
    action: 'settle',
    requestId,
    status: 'rejected',
    resolution: 'The proposed change contradicts the spec.',
  })
  assert.equal(settled.isError, false, settled.text)

  const ledgerBefore = await readFile(ledgerPath(), 'utf8')
  const workspaceBefore = await snapshotDirectory(workspace)

  const read = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'repair_requests',
    workspace,
  })
  assert.equal(read.isError, false, read.text)
  assert.equal(read.result.value.action, 'repair_requests')
  assert.match(read.result.value.message, /repair request\(s\): /u)
  const rows = read.result.value.requests
  assert.ok(Array.isArray(rows))
  const found = rows.find(row => row.id === requestId)
  assert.ok(found, 'the controller sees the settled request through the read-only action')
  assert.equal(found.status, 'rejected')
  assert.equal(found.resolution, 'The proposed change contradicts the spec.')

  const filtered = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'repair_requests',
    workspace,
    requestStatus: 'accepted',
  })
  assert.equal(filtered.isError, false, filtered.text)
  assert.equal(filtered.result.value.requests.some(row => row.id === requestId), false,
    'the optional status filter narrows the ledger read')

  // Read-only: the ledger and every Workspace file stay byte-identical and no
  // run or grant state appears.
  assert.equal(await readFile(ledgerPath(), 'utf8'), ledgerBefore, 'the ledger is untouched by the read action')
  assert.deepEqual(await snapshotDirectory(workspace), workspaceBefore)

  // The role boundary is unchanged: a non-controller may not read the ledger
  // through superagent_portfolio, and the controller still cannot settle.
  const denied = await callTool(ctx, agent, PORTFOLIO_TOOL, { action: 'repair_requests', workspace })
  assert.equal(denied.isError, true, denied.text)
  assert.match(denied.text, /Only the Portfolio Controller Session may read the repair-request ledger/u)

  const controllerSettle = await callTool(ctx, controller, REPAIR_TOOL, {
    action: 'settle',
    requestId,
    status: 'accepted',
    resolution: 'The controller cannot settle.',
  })
  assert.equal(controllerSettle.isError, true, controllerSettle.text)
  assert.match(controllerSettle.text, /not in the Portfolio Controller whitelist/u)
  assert.equal(await readFile(ledgerPath(), 'utf8'), ledgerBefore, 'the controller write attempt leaves the ledger byte-identical')
})

test('a notification failure does not fail the settle; it is journaled and retried by a later settle', async () => {
  const { workspace, agent } = await createBoundWorkspace('notify-fail')
  await mkdir(join(workspace, '.scratch', 'demo', 'issues'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'demo', 'spec.md'), '# demo spec\n\nBuild the widget.\n', 'utf8')
  const controller = await ensureController()

  // A second request is left open and then settled while the recorded
  // controller identity names a Session that cannot be resolved.
  const recorded = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, {
    task: 'demo/02',
    phenomenon: 'The acceptance still contradicts the spec.',
  }))
  assert.equal(recorded.isError, false, recorded.text)
  const requestId = recorded.result.value.request.id

  const controllerRecordBefore = await readFile(controllerPath(), 'utf8')
  const brokenController = JSON.parse(controllerRecordBefore)
  brokenController.controller.sessionId = 'missing-controller-session'
  await writeFile(controllerPath(), `${JSON.stringify(brokenController, null, 2)}\n`, 'utf8')

  try {
    const settled = await callTool(ctx, agent, REPAIR_TOOL, {
      action: 'settle',
      requestId,
      status: 'accepted',
      resolution: 'Settled while the controller prompt is failing.',
      reference: 'commit def456',
    })
    assert.equal(settled.isError, false, `a notification failure must not fail the settle: ${settled.text}`)
    assert.match(settled.text, new RegExp(`Settled repair request ${requestId} as accepted`, 'u'))

    const ledger = await readJson(ledgerPath())
    assert.equal(ledger.requests[requestId].status, 'accepted', 'the settle is persisted despite the failed notification')

    const failedJournal = await readJson(journalPath())
    const failedEntry = failedJournal.notifications[`${requestId}:accepted`]
    assert.ok(failedEntry, 'the failed notification is recorded in the durable journal')
    assert.equal(failedEntry.attempts, 1)
    assert.equal(failedEntry.notifiedAt, undefined)
    assert.equal(typeof failedEntry.lastError, 'string')
    assert.notEqual(failedEntry.lastError, '', 'the failure carries a readable error')
    assert.equal(failedEntry.resolution, 'Settled while the controller prompt is failing.')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal((await notificationsFor(requestId)).length, 0, 'no notification reached the controller while delivery failed')
  } finally {
    await writeFile(controllerPath(), controllerRecordBefore, 'utf8')
  }

  // The next successful settle drains the earlier failed entry and delivers
  // both notifications, once each.
  const recordedNext = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, {
    task: 'demo/03',
    phenomenon: 'Another request waits for a planning decision.',
  }))
  assert.equal(recordedNext.isError, false, recordedNext.text)
  const nextId = recordedNext.result.value.request.id
  const settledNext = await callTool(ctx, agent, REPAIR_TOOL, {
    action: 'settle',
    requestId: nextId,
    status: 'stale',
    resolution: 'The request no longer applies.',
  })
  assert.equal(settledNext.isError, false, settledNext.text)

  await waitFor(async () => (await notificationsFor(requestId)).length === 1, 'the retried notification of the failed settle')
  await waitFor(async () => (await notificationsFor(nextId)).length === 1, 'the notification of the later settle')
  const retried = await notificationsFor(requestId)
  const retriedPayload = notificationPayload(retried[0])
  assert.equal(retriedPayload.requestId, requestId)
  assert.equal(retriedPayload.status, 'accepted')
  assert.equal(retriedPayload.resolution, 'Settled while the controller prompt is failing.')
  assert.equal(retriedPayload.reference, 'commit def456')

  const delivered = await readJson(journalPath())
  const deliveredEntry = delivered.notifications[`${requestId}:accepted`]
  assert.equal(deliveredEntry.attempts, 2, 'the failed entry was retried once')
  assert.equal(typeof deliveredEntry.notifiedAt, 'string')
  assert.equal(deliveredEntry.lastError, undefined)

  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal((await notificationsFor(requestId)).length, 1, 'the retry never delivers the same terminal state twice')
  assert.equal((await notificationsFor(nextId)).length, 1)
})
