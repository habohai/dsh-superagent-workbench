import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'

let host
let ctx
let pluginModule
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

test('a stalled queue observation becomes one open config repair request the Domain Lead can read', async () => {
  const base = await mkdtemp(join(host.home, 'repair-stall-'))
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, {
    title: 'repair stall workbench',
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/repair-stall' }],
  })
  const handle = await ctx.agents.create({
    sessionId: 'repair-stall-main',
    meta: { cwd: base },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  handles.push(handle)
  const agent = handle.agent
  const entered = await callTool(ctx, agent, 'superagent_workspace', { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  const root = await realpath(workspace)
  await mkdir(join(root, '.scratch', 'demo', 'issues'), { recursive: true })

  const queueModule = await import(pathToFileURL(join(host.workspace, 'lib', 'integration-queue.js')).href)
  const repairModule = await import(pathToFileURL(join(host.workspace, 'lib', 'repair-requests.js')).href)
  const now = new Date().toISOString()
  const evidence = {
    reasons: ['duration', 'heartbeat'],
    requestId: 'req-repair-stalled',
    kind: 'verify',
    task: 'demo/02',
    elapsedMs: 16 * 60_000,
    startedAt: now,
    heartbeatAt: now,
    heartbeatAgeMs: 3 * 60_000 + 5_000,
    thresholdMs: 15 * 60_000,
    heartbeatThresholdMs: 3 * 60_000,
    outputTail: '✓ 512 tests passed',
    stalledAt: now,
  }
  const queueStore = new queueModule.IntegrationQueueStore()
  await queueStore.run(async (state) => {
    state.workspaces[root] = {
      requests: [{
        id: 'req-repair-stalled',
        kind: 'verify',
        workspace: root,
        feature: 'demo',
        task: 'demo/02',
        submitter: 'orchestrator-1',
        status: 'stalled',
        attempts: 1,
        result: null,
        createdAt: now,
        updatedAt: now,
        startedAt: now,
        heartbeatAt: now,
        outputTail: '✓ 512 tests passed',
        stall: evidence,
      }],
    }
  })

  const repairStore = new repairModule.RepairRequestStore()
  const first = await repairModule.recordIntegrationQueueStallRepair({
    store: repairStore,
    workspace: root,
    feature: 'demo',
    request: { id: 'req-repair-stalled', kind: 'verify', task: 'demo/02' },
    evidence,
    requestedBy: 'orchestrator-1',
    now: Date.parse(now),
  })
  assert.equal(first.created, true)
  assert.equal(first.request.kind, 'config')
  // A repeated observation refreshes the same open row instead of adding one.
  const again = await repairModule.recordIntegrationQueueStallRepair({
    store: repairStore,
    workspace: root,
    feature: 'demo',
    request: { id: 'req-repair-stalled', kind: 'verify', task: 'demo/02' },
    evidence,
    requestedBy: 'orchestrator-1',
    now: Date.parse(now) + 1_000,
  })
  assert.equal(again.created, false)

  // The Domain Lead reads it through the real repair tool, together with the
  // stalled need_you row that points at the cancel exit.
  const repair = await callTool(ctx, agent, 'superagent_repair', { action: 'read' })
  assert.equal(repair.isError, false, repair.text)
  assert.equal(repair.result.value.openRequests, 1, `one open config request: ${repair.text}`)
  assert.match(repair.text, /demo\/02 \| config \| routine/u)
  assert.match(repair.text, /heartbeat threshold 3m 0s/u)
  assert.match(repair.text, /queue-stalled:req-repair-stalled/u,
    'the pending section names the stalled need_you row')

  // Cancelling the request is the human exit; it does not silently settle the
  // repair request, which stays the Domain Lead's decision.
  const cancelled = await callTool(ctx, agent, 'superagent_workspace', {
    action: 'cancel-queue-request',
    queueRequestId: 'req-repair-stalled',
  })
  assert.equal(cancelled.isError, false, cancelled.text)
  assert.equal(cancelled.result.value.queueCancelled, true)
  const afterCancel = await callTool(ctx, agent, 'superagent_repair', { action: 'read' })
  assert.equal(afterCancel.result.value.openRequests, 1, 'the repair request stays open after a cancel')
  assert.doesNotMatch(afterCancel.text, /queue-stalled:req-repair-stalled/u,
    'the cancelled request no longer appears as a pending need_you row')
})
