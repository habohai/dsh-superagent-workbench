import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
  createWorkbenchWorkspace,
} from './helpers/workspace-fixture.mjs'
import {
  lastUserNotificationCard, latestNotificationGrantId,
  integrationWakeGrantId, integrationWakeMessagesOf, notificationCardOf, notificationCardsOf,
  deferred,
  emitText,
  emitToolCall,
  runPlan,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const RUN_TOOL = 'superagent_run'
const REVIEW_TOOL = 'superagent_review'
const PORTFOLIO_TOOL = 'superagent_portfolio'

let host
let ctx
let LlmAdapter
let controllerSessionId
const handles = []
const disposers = []
const startedGrants = new Set()
const handledWakes = new Map()
const orchestratorTurns = []
const reviewedGrants = new Set()
const workerBehaviors = {}
let worker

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

function wakeMessagesOf(options) {
  return integrationWakeMessagesOf(options)
}

function errorCode(result) {
  return result.result.error?.info?.code
    ?? /\[([a-z-]+)\]\s*$/u.exec(result.text)?.[1]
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
  const repos = [{
    slot: 'repo-a',
    main: join(base, 'repo-a-main'),
    branch: `feature/${label}`,
  }]
  await createWorkbenchWorkspace(workspace, { title: `${label} workbench`, repos })
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  const { realpath } = await import('node:fs/promises')
  return { base, workspace: await realpath(workspace), agent }
}

async function writeTicket(workspace, feature, fileName, content = ticketBody('01', 'Build widget')) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
}

async function writeSpec(workspace, feature) {
  const directory = join(workspace, '.scratch', feature)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'spec.md'), `# ${feature} spec\n\nBuild the widget.\n`, 'utf8')
}

async function seedReadyFeature(workspace, feature) {
  await writeSpec(workspace, feature)
  await writeTicket(workspace, feature, '01-build-widget.md')
}

async function ensureController() {
  if (controllerSessionId !== undefined) return ctx.agents.get(controllerSessionId)
  const anchorBase = await freshDir('batch-anchor')
  const anchor = await newAgent('batch-anchor-main', anchorBase)
  const first = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(first.ok, true, first.text)
  controllerSessionId = first.value.sessionId
  await waitIdle(ctx.agents.get(controllerSessionId))
  return ctx.agents.get(controllerSessionId)
}

async function invokeWorkspaceBatch(agent, text = '/workspace-dispatch') {
  agent.followup({
    id: `workspace-dispatch-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  assert.ok(
    events.some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === 'workspace-dispatch'),
    'the real Host injected the workspace-dispatch skill instructions for the user message',
  )
}

function batchStatePath() {
  return join(host.home, 'data', 'dsh-superagent-workbench', 'batches.json')
}

async function readBatchFile() {
  return JSON.parse(await readFile(batchStatePath(), 'utf8'))
}

async function batchStatus(controller, batchId) {
  return await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_status',
    ...(batchId === undefined ? {} : { batchId }),
  })
}

async function diagnosticState(items) {
  const directory = join(host.home, 'data', 'dsh-superagent-workbench')
  const readJson = async (name) => {
    try {
      return JSON.parse(await readFile(join(directory, name), 'utf8'))
    } catch (error) {
      return { error: String(error) }
    }
  }
  const runs = await readJson('runs.json')
  const grants = await readJson('run-grants.json')
  const failures = await readJson('orchestrator-failures.json')
  const workspaces = new Set(items.map(item => item.workspace))
  const grantIds = new Set(items.map(item => item.grantId).filter(id => typeof id === 'string'))
  return {
    runs: Object.fromEntries(Object.entries(runs.runs ?? {}).filter(([key]) => (
      [...workspaces].some(workspace => key.startsWith(workspace))
    ))),
    grants: Object.fromEntries(Object.entries(grants.grants ?? {}).filter(([id]) => grantIds.has(id))),
    failures: Object.fromEntries(Object.entries(failures.failures ?? {}).filter(([, value]) => (
      workspaces.has(value.workspace)
    ))),
  }
}

async function waitForBatchTerminal(controller, batchId, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (true) {
    const current = await batchStatus(controller, batchId)
    assert.equal(current.isError, false, current.text)
    last = current.result.value.batches[0]
    if (last.items.every(item => ['completed', 'stopped', 'failed', 'expired', 'revoked'].includes(item.status))) {
      return last
    }
    if (Date.now() > deadline) {
      const durable = await diagnosticState(last.items)
      throw new Error(`timed out waiting for ${label}: ${JSON.stringify({
        batchId,
        items: last.items,
        startedGrants: [...startedGrants],
        orchestratorTurns,
        durable,
      })}`)
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

before(async () => {
  host = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
`,
  })
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
  worker = scriptedWorker(workerBehaviors)

  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'session-title') {
        yield* emitText('title')
        return
      }
      const toolNames = (options.tools ?? []).map(tool => tool.name)
      if (/# Task Packet \S+ — /u.test(messageText(options))) {
        yield* worker(options)
        return
      }
      const text = messageText(options)
      if (text.includes('Superagent Run Orchestrator')) {
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(text)?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        if (lastUserNotificationCard(options)?.k === 'orchestrator-review') {
          if (!reviewedGrants.has(grantId)) {
            reviewedGrants.add(grantId)
            const feature = /Superagent feature "([^"]+)"/u.exec(text)?.[1]
            assert.ok(feature, 'the orchestrator prompt names the feature')
            yield* emitToolCall(REVIEW_TOOL, {
              action: 'record',
              feature,
              reviewer: 'orchestrator-review',
              verdict: 'pass',
              summary: 'The orchestrator reviewed the completed Task set against the spec.',
            })
            return
          }
          yield* emitText('orchestrator recorded the overall review')
          return
        }
        const wakes = wakeMessagesOf(options)
        const handled = handledWakes.get(grantId) ?? 0
        if (wakes.length > handled) {
          // An integration queue result wakes the suspended orchestrator to
          // call superagent_run start again under the SAME grant.
          handledWakes.set(grantId, wakes.length)
          const wakeGrantId = integrationWakeGrantId(wakes.at(-1))
          assert.ok(wakeGrantId, 'the Host wake message names the same run grant')
          assert.equal(wakeGrantId, grantId, 'the wake names this orchestrator\'s grant')
          yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
          return
        }
        orchestratorTurns.push({
          grantId,
          alreadyStarted: startedGrants.has(grantId),
          tail: text.slice(-1200),
        })
        if (!startedGrants.has(grantId)) {
          startedGrants.add(grantId)
          yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
          return
        }
        yield* emitText('orchestrator finished')
        return
      }
      yield* emitText('acknowledged')
    }
  }
  const dispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
  disposers.push(dispose)
})

after(async () => {
  for (const dispose of disposers.reverse()) {
    try {
      dispose()
    } catch {
      // The Host may already have disposed the registration.
    }
  }
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

test('one human batch command authorizes and opens several features, each with its own controller grant', async () => {
  const controller = await ensureController()
  const first = await createBoundWorkspace('batch-one')
  const second = await createBoundWorkspace('batch-two')
  await seedReadyFeature(first.workspace, 'demo')
  await seedReadyFeature(second.workspace, 'demo')

  await invokeWorkspaceBatch(controller)
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [
      { workspace: first.workspace, feature: 'demo' },
      { workspace: second.workspace, feature: 'demo' },
    ],
  })
  assert.equal(authorized.isError, false, authorized.text)
  const batch = authorized.result.value.batch
  assert.equal(batch.items.length, 2)
  assert.equal(batch.authorizedBy, controllerSessionId)
  assert.equal(batch.allReady, false)
  for (const item of batch.items) {
    assert.equal(item.status, 'pending')
    assert.equal(Date.parse(item.expiresAt) - Date.parse(item.submittedAt), 24 * 60 * 60 * 1000)
  }

  // The Host wrote the batch record to plugin data.
  const stored = await readBatchFile()
  assert.equal(stored.version, 1)
  assert.equal(stored.batches[batch.id].items.length, 2)
  assert.equal(stored.batches[batch.id].authorizedBy, controllerSessionId)
  assert.equal(stored.sessions[controllerSessionId].consumedInvocationSeq > 0, true)

  // Replaying the same human invocation cannot authorize a second batch.
  const replayed = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [{ workspace: first.workspace, feature: 'demo' }],
  })
  assert.equal(replayed.isError, true)
  assert.equal(errorCode(replayed), 'human-invocation-consumed')

  // A pair outside the authorized batch is refused, so the controller never
  // crosses outside the batch it was given.
  const outsider = await createBoundWorkspace('batch-outsider')
  await seedReadyFeature(outsider.workspace, 'demo')
  const crossed = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_open',
    batchId: batch.id,
    items: [{ workspace: outsider.workspace, feature: 'demo', plan: [runPlan('demo', '01')] }],
  })
  assert.equal(crossed.isError, true)
  assert.equal(errorCode(crossed), 'batch-item-not-authorized')
  assert.match(crossed.text, /never crosses outside|not an authorized item/u)
  const outsiderDelegate = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: outsider.workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(outsiderDelegate.isError, true)
  assert.equal(errorCode(outsiderDelegate), 'batch-item-not-authorized')

  // Open the two authorized items in one batch_open call with their plans.
  const opened = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_open',
    batchId: batch.id,
    items: [
      { workspace: first.workspace, feature: 'demo', plan: [runPlan('demo', '01')] },
      { workspace: second.workspace, feature: 'demo', plan: [runPlan('demo', '01')] },
    ],
  })
  assert.equal(opened.isError, false, opened.text)
  const openedBatch = opened.result.value.batch
  assert.equal(openedBatch.items.every(item => item.status === 'started'), true)
  assert.equal(openedBatch.items.every(item => typeof item.grantId === 'string'), true)
  assert.equal(new Set(openedBatch.items.map(item => item.grantId)).size, 2, 'each item gets its own grant')

  const { RunGrantStore } = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  const grants = await new RunGrantStore().read()
  for (const item of openedBatch.items) {
    const grant = grants.grants[item.grantId]
    assert.equal(grant.authorizedBy, controllerSessionId, 'the controller authorizes the item grant')
    assert.equal(grant.workspace, item.workspace, 'the grant carries that item workspace root')
    assert.equal(grant.feature, item.feature)
    assert.equal(grant.orchestrator, item.orchestrator)
  }

  const completed = await waitForBatchTerminal(controller, batch.id, 'both batch items to complete')
  assert.equal(completed.items.every(item => item.status === 'completed'), true, JSON.stringify(completed.items))
  assert.equal(completed.items.every(item => item.result === 'completed'), true)
  assert.equal(completed.items.every(item => typeof item.finishedAt === 'string'), true)

  // The delivered .scratch ticket of each item was integrated.
  for (const workspace of [first.workspace, second.workspace]) {
    const ticket = await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-build-widget.md'), 'utf8')
    assert.match(ticket, /\*\*Execution:\*\*\s*(done|review)/u)
  }
})

test('all ready authorizes every ready feature across Workspaces and leaves non-ready ones out', async () => {
  const controller = await ensureController()
  const ready = await createBoundWorkspace('batch-allready')
  await seedReadyFeature(ready.workspace, 'ready-one')
  // No spec and no ticket: this feature is not ready.
  await writeTicket(ready.workspace, 'not-ready', '01-build-widget.md')

  await invokeWorkspaceBatch(controller, '/workspace-dispatch all ready')
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'batch_authorize', allReady: true })
  assert.equal(authorized.isError, false, authorized.text)
  const batch = authorized.result.value.batch
  assert.equal(batch.allReady, true)
  const pairs = batch.items.map(item => `${item.workspace} ${item.feature}`)
  assert.ok(pairs.includes(`${ready.workspace} ready-one`), 'the ready feature is authorized')
  assert.equal(pairs.some(pair => pair.endsWith(' not-ready')), false, 'a feature without a spec is not authorized')
  assert.equal(batch.items.every(item => item.status === 'pending'), true)

  // The same ready pair cannot be authorized again while its item is pending.
  await invokeWorkspaceBatch(controller)
  const duplicate = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [{ workspace: ready.workspace, feature: 'ready-one' }],
  })
  assert.equal(duplicate.isError, true)
  assert.match(duplicate.text, /already authorized/u)
})

test('expired unstarted items are swept and can never be opened', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('batch-expiry')
  await seedReadyFeature(target.workspace, 'expiry')

  await invokeWorkspaceBatch(controller)
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [{ workspace: target.workspace, feature: 'expiry' }],
  })
  assert.equal(authorized.isError, false, authorized.text)
  const batchId = authorized.result.value.batch.id

  // Move the item's deadline into the past in the Host-owned record.
  const stored = await readBatchFile()
  const item = stored.batches[batchId].items[0]
  item.expiresAt = new Date(Date.now() - 1000).toISOString()
  await writeFile(batchStatePath(), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

  const status = await batchStatus(controller, batchId)
  assert.equal(status.isError, false, status.text)
  const expired = status.result.value.batches[0].items[0]
  assert.equal(expired.status, 'expired')
  assert.ok(expired.expiredAt)
  assert.equal(expired.grantId, undefined)

  const opened = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_open',
    batchId,
    items: [{ workspace: target.workspace, feature: 'expiry', plan: [runPlan('expiry', '01')] }],
  })
  assert.equal(opened.isError, false, opened.text)
  assert.equal(opened.result.value.batch.items[0].status, 'expired')
  assert.equal(opened.result.value.batch.items[0].grantId, undefined)

  // delegate on the expired item is refused with a stable batch code.
  const delegated = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    batchId,
    workspace: target.workspace,
    feature: 'expiry',
    plan: [runPlan('expiry', '01')],
  })
  assert.equal(delegated.isError, true)
  assert.equal(errorCode(delegated), 'batch-item-unavailable')

  const runState = await readFile(join(host.home, 'data', 'dsh-superagent-workbench', 'runs.json'), 'utf8')
    .then(JSON.parse)
    .catch(() => ({ runs: {} }))
  assert.equal(
    Object.values(runState.runs ?? {}).some(record => record.feature === 'expiry'),
    false,
    'an expired item never started a run',
  )
})

test('revoke affects only unstarted items while a started run continues to completion', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('batch-revoke')
  await seedReadyFeature(target.workspace, 'alpha')
  await seedReadyFeature(target.workspace, 'beta')

  await invokeWorkspaceBatch(controller)
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [
      { workspace: target.workspace, feature: 'alpha' },
      { workspace: target.workspace, feature: 'beta' },
    ],
  })
  assert.equal(authorized.isError, false, authorized.text)
  const batchId = authorized.result.value.batch.id

  const gate = deferred()
  workerBehaviors['alpha/01'] = { gates: [gate.promise] }

  const opened = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_open',
    batchId,
    items: [{ workspace: target.workspace, feature: 'alpha', plan: [runPlan('alpha', '01')] }],
  })
  assert.equal(opened.isError, false, opened.text)
  const alpha = opened.result.value.batch.items.find(item => item.feature === 'alpha')
  const beta = opened.result.value.batch.items.find(item => item.feature === 'beta')
  assert.equal(alpha.status, 'started')
  assert.equal(beta.status, 'pending')

  await invokeWorkspaceBatch(controller, `/workspace-dispatch revoke ${batchId}`)
  const revoked = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'batch_revoke', batchId })
  assert.equal(revoked.isError, false, revoked.text)
  const after = revoked.result.value.batch
  assert.equal(after.items.find(item => item.feature === 'beta').status, 'revoked')
  assert.equal(after.items.find(item => item.feature === 'alpha').status, 'started', 'a started item is not revoked')
  assert.equal(after.items.find(item => item.feature === 'alpha').grantId, alpha.grantId)

  // Let the running Worker finish: the started run is not interrupted by the revoke.
  gate.resolve()
  const final = await waitForBatchTerminal(controller, batchId, 'the started alpha run to complete after revoke')
  const finalAlpha = final.items.find(item => item.feature === 'alpha')
  const finalBeta = final.items.find(item => item.feature === 'beta')
  assert.equal(finalAlpha.status, 'completed', JSON.stringify(finalAlpha))
  assert.equal(finalAlpha.result, 'completed')
  assert.equal(finalBeta.status, 'revoked')
  assert.equal(finalBeta.grantId, undefined)

  // The revoked beta item cannot be opened afterwards.
  const reopen = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_open',
    batchId,
    items: [{ workspace: target.workspace, feature: 'beta', plan: [runPlan('beta', '01')] }],
  })
  assert.equal(reopen.isError, false, reopen.text)
  assert.equal(reopen.result.value.batch.items.find(item => item.feature === 'beta').status, 'revoked')
})

test('a controller delegate without an authorized batch item is refused', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('batch-unauthorized')
  await seedReadyFeature(target.workspace, 'unauthorized')

  const delegated = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: target.workspace,
    feature: 'unauthorized',
    plan: [runPlan('unauthorized', '01')],
  })
  assert.equal(delegated.isError, true)
  assert.equal(errorCode(delegated), 'batch-item-not-authorized')
  assert.match(delegated.text, /authorized batch|batch-item-not-authorized/u)
})

test('all ready skips legacy marker-only and compacted archived features', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('batch-allready-archived')
  const marker = `${JSON.stringify({ archivedAt: '2026-12-31T10:00:00.000Z', archivedBy: controllerSessionId })}\n`
  await seedReadyFeature(target.workspace, 'live-ready')
  await seedReadyFeature(target.workspace, 'legacy-archived')
  await writeFile(join(target.workspace, '.scratch', 'legacy-archived', '.archive.json'), marker, 'utf8')
  await seedReadyFeature(target.workspace, 'cold-archived')
  const coldArchive = join(target.workspace, '.scratch', 'archive', 'cold-archived')
  await mkdir(coldArchive, { recursive: true })
  await rename(
    join(target.workspace, '.scratch', 'cold-archived', 'spec.md'),
    join(coldArchive, 'spec.md'),
  )
  await rename(
    join(target.workspace, '.scratch', 'cold-archived', 'issues'),
    join(coldArchive, 'issues'),
  )
  await writeFile(join(target.workspace, '.scratch', 'cold-archived', '.archive.json'), marker, 'utf8')

  await invokeWorkspaceBatch(controller, '/workspace-dispatch all ready')
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'batch_authorize', allReady: true })
  assert.equal(authorized.isError, false, authorized.text)
  const batch = authorized.result.value.batch
  assert.equal(batch.allReady, true)
  const pairs = batch.items.map(item => `${item.workspace} ${item.feature}`)
  assert.ok(pairs.includes(`${target.workspace} live-ready`), 'the active ready feature is authorized')
  for (const archived of ['legacy-archived', 'cold-archived']) {
    assert.equal(
      pairs.some(pair => pair === `${target.workspace} ${archived}`),
      false,
      `${archived} is never listed in an allReady batch`,
    )
    assert.equal(
      batch.items.some(item => item.workspace === target.workspace && item.feature === archived),
      false,
      `${archived} has no batch item`,
    )
  }
})
