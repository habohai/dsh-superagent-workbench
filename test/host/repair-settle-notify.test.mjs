/**
 * Real Host acceptance for session-host-notifications/01: settling a repair
 * request is pure information. The Host has already handled the settle, so no
 * `SUPERAGENT_REPAIR_SETTLED` message, no wake and no session-context entry is
 * produced. The settled Host state (the repair-request ledger) stays
 * queryable through the existing read paths.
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

function eventText(event) {
  const content = event.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block?.type === 'text').map(block => block.text).join('')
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

/** Every reverse settlement notification in the controller's durable Session log. */
async function notificationEvents() {
  const snapshot = await ctx.sessionQuery.readSession(controllerSessionId)
  return snapshot.events
    .filter(event => event.type === 'user/message' && eventText(event).includes('SUPERAGENT_REPAIR_SETTLED'))
    .map(event => eventText(event))
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

const dataDirectory = () => join(host.home, 'data', 'dsh-superagent-workbench')
const ledgerPath = () => join(dataDirectory(), 'repair-requests.json')
const journalPath = () => join(dataDirectory(), 'repair-settle-notifications.json')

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

test('settling a repair request sends no notification, writes no journal and wakes nobody', async () => {
  const { workspace, agent } = await createBoundWorkspace('notify-one')
  await mkdir(join(workspace, '.scratch', 'demo', 'issues'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'demo', 'spec.md'), '# demo spec\n\nBuild the widget.\n', 'utf8')
  const controller = await ensureController()

  const recorded = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace))
  assert.equal(recorded.isError, false, recorded.text)
  const requestId = recorded.result.value.request.id
  assert.equal(recorded.result.value.request.status, 'open')

  await waitIdle(controller)
  const logBefore = await ctx.sessionQuery.readSession(controllerSessionId)
  const userMessagesBefore = logBefore.events.filter(event => event.type === 'user/message').length

  const settled = await callTool(ctx, agent, REPAIR_TOOL, {
    action: 'settle',
    requestId,
    status: 'accepted',
    resolution: 'Applied the acceptance fix.',
    reference: 'commit abc123',
  })
  assert.equal(settled.isError, false, settled.text)
  assert.match(settled.text, new RegExp(`Settled repair request ${requestId} as accepted`, 'u'))

  // The ledger is terminal. The Host handled the settle; there is no state a
  // notification would still need to carry.
  const ledger = await readJson(ledgerPath())
  assert.equal(ledger.requests[requestId].status, 'accepted')
  assert.equal(ledger.requests[requestId].resolution, 'Applied the acceptance fix.')
  assert.equal(ledger.requests[requestId].reference, 'commit abc123')

  await new Promise(resolve => setTimeout(resolve, 300))
  await waitIdle(controller)

  // No message, no wake, no context: the controller log gains no user/message
  // and contains no SUPERAGENT_REPAIR_SETTLED marker or Host notification
  // source. This is the pure-information classification, not a failed send.
  assert.deepEqual(await notificationEvents(), [])
  const logAfter = await ctx.sessionQuery.readSession(controllerSessionId)
  assert.equal(logAfter.events.filter(event => event.type === 'user/message').length, userMessagesBefore,
    'settling does not wake the controller or add a context entry')
  const userNotificationEvents = logAfter.events.filter(event =>
    event.type === 'user/message' && event.data?.source?.kind === 'superagent-session-notification')
  assert.deepEqual(userNotificationEvents, [], 'no Host notification card is produced for a settle')
  assert.equal(JSON.stringify(logAfter.events).includes('SUPERAGENT_REPAIR_SETTLED'), false)

  // The old durable notification journal is never created.
  await assert.rejects(readFile(journalPath(), 'utf8'), (error) => error.code === 'ENOENT')

  // The Host state remains queryable through the existing read paths.
  const read = await callTool(ctx, agent, REPAIR_TOOL, { action: 'read' })
  assert.equal(read.isError, false, read.text)
  assert.equal(read.result.value.openRequests, 0, 'the settled request is no longer open')
  assert.match(read.result.value.report, /Recently settled/u)

  const ledgerRead = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'repair_requests',
    workspace,
  })
  assert.equal(ledgerRead.isError, false, ledgerRead.text)
  const found = ledgerRead.result.value.requests.find(row => row.id === requestId)
  assert.ok(found, 'the controller sees the settled request through the read-only action')
  assert.equal(found.status, 'accepted')
  assert.equal(found.resolution, 'Applied the acceptance fix.')
  assert.equal(found.reference, 'commit abc123')

  // A repeated settle of the same terminal state is refused and still changes
  // nothing; a terminal-state conversion is refused the same way.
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
  assert.deepEqual(await notificationEvents(), [])
  assert.equal((await ctx.sessionQuery.readSession(controllerSessionId)).events
    .filter(event => event.type === 'user/message').length, userMessagesBefore)
  await assert.rejects(readFile(journalPath(), 'utf8'), (error) => error.code === 'ENOENT')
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
  assert.match(denied.text, /Workspace Domain Lead/u)
  assert.match(denied.text, /Portfolio Controller/u)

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
