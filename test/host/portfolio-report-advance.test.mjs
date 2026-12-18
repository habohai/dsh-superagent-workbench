import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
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
  emitText,
  emitToolCall,
  report,
  runPlan,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const RUN_TOOL = 'superagent_run'
const PORTFOLIO_TOOL = 'superagent_portfolio'
const REVIEW_TOOL = 'superagent_review'

let host
let ctx
let LlmAdapter
let controllerSessionId
const handles = []
const disposers = []
let worker
const workerBehaviors = {}

/** Per-feature scripted orchestrator handler, set by each test. */
const orchestratorHandlers = new Map()
/** Scripted controller model, replaced by each test. */
let controllerHandler = async function* () {
  yield* emitText('Portfolio Controller ready.')
}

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

function lastUserMessageText(options) {
  const messages = (options.messages ?? []).filter(message => message.role === 'user')
  return messages.length === 0 ? '' : messageText({ messages: [messages.at(-1)] })
}

function lastMessageText(options) {
  const messages = options.messages ?? []
  return messages.length === 0 ? '' : messageText({ messages: [messages.at(-1)] })
}

/** Delivered orchestrator report messages (not the controller's own prompt). */
function reportMessagesOf(options) {
  return (options.messages ?? [])
    .filter(message => message.role === 'user')
    .map(message => messageText({ messages: [message] }))
    .filter(text => /SUPERAGENT_REPORT (?:completed|need-human|failed)/u.test(text))
    .filter(text => !text.includes('<skill_content'))
}

function wakeMessagesOf(options) {
  return (options.messages ?? []).filter(message => message.role === 'user'
    && messageText({ messages: [message] }).includes('integration queue request'))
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

async function waitUntil(predicate, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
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
  const anchorBase = await freshDir('report-anchor')
  const anchor = await newAgent('report-anchor-main', anchorBase)
  const first = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(first.ok, true, first.text)
  controllerSessionId = first.value.sessionId
  await waitIdle(ctx.agents.get(controllerSessionId))
  return ctx.agents.get(controllerSessionId)
}

async function invokeWorkspaceBatch(agent, text = '/workspace-batch') {
  agent.followup({
    id: `workspace-batch-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  assert.ok(
    events.some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === 'workspace-batch'),
    'the real Host injected the workspace-batch skill instructions for the user message',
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

async function waitForBatchTerminal(controller, batchId, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const current = await batchStatus(controller, batchId)
    assert.equal(current.isError, false, current.text)
    const batch = current.result.value.batches[0]
    if (batch.items.every(item => ['completed', 'stopped', 'failed', 'expired', 'revoked'].includes(item.status))) {
      return batch
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}: ${JSON.stringify({ batchId, items: batch.items })}`)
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
      if (toolNames.includes('structured_output')) {
        yield* worker(options)
        return
      }
      const text = messageText(options)
      if (text.includes('Superagent Run Orchestrator')) {
        const feature = /Superagent feature "([^"]+)"/u.exec(text)?.[1]
        const handler = orchestratorHandlers.get(feature)
        assert.ok(handler, `no scripted orchestrator handler for feature ${String(feature)}`)
        yield* handler(options)
        return
      }
      if (text.includes('Superagent Portfolio Controller')) {
        yield* controllerHandler(options)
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

test('the orchestrator reports completed / need-human / failed to the controller with same-tree send_message', async () => {
  const controller = await ensureController()
  const bound = await createBoundWorkspace('report-states')
  await seedReadyFeature(bound.workspace, 'triage')

  const states = ['completed', 'need-human', 'failed']
  let step = 0
  let delivered = 0
  orchestratorHandlers.set('triage', async function* (options) {
    const text = messageText(options)
    assert.match(text, /send_message/u, 'the orchestrator prompt names the reporting tool')
    assert.match(text, /SUPERAGENT_REPORT completed/u)
    assert.match(text, /"lead"/u, 'the prompt names the authorizing Session by its tree address')
    if (step < states.length) {
      if (step > 0) {
        assert.match(text, /message delivered to agent lead/u, 'the previous same-tree send_message succeeded')
        delivered += 1
      }
      const state = states[step]
      step += 1
      yield* emitToolCall('send_message', {
        agent: 'lead',
        message: `SUPERAGENT_REPORT ${state}\nworkspace: ${bound.workspace}\nfeature: triage\ngrant: test-grant\nOne-line detail for ${state}.`,
      })
      return
    }
    assert.match(text, /message delivered to agent lead/u, 'the last same-tree send_message succeeded')
    delivered += 1
    yield* emitText('reported the three states')
  })

  const controllerReports = []
  let handledReports = 0
  controllerHandler = async function* (options) {
    const reports = reportMessagesOf(options)
    if (reports.length > handledReports) {
      controllerReports.push(...reports.slice(handledReports))
      handledReports = reports.length
      yield* emitText('acknowledged the orchestrator report')
      return
    }
    yield* emitText('Portfolio Controller ready.')
  }

  await invokeWorkspaceBatch(controller)
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [{ workspace: bound.workspace, feature: 'triage' }],
  })
  assert.equal(authorized.isError, false, authorized.text)
  const batch = authorized.result.value.batch
  const opened = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_open',
    batchId: batch.id,
    items: [{ workspace: bound.workspace, feature: 'triage', plan: [runPlan('triage', '01')] }],
  })
  assert.equal(opened.isError, false, opened.text)
  const orchestratorId = opened.result.value.batch.items[0].orchestrator
  assert.equal(typeof orchestratorId, 'string')

  await waitUntil(() => step >= 3 && delivered >= 3 && controllerReports.length >= 3, 'the controller to be woken by all three reports')
  assert.equal(delivered, 3, 'all three same-tree send_message calls succeeded')
  for (const state of states) {
    assert.ok(
      controllerReports.some(report => report.includes(`SUPERAGENT_REPORT ${state}`)),
      `the controller was woken with the ${state} report`,
    )
  }
  assert.ok(controllerReports.every(report => report.includes(bound.workspace) && report.includes('triage')))
  await waitUntil(
    () => !ctx.agents.get(orchestratorId) || ctx.agents.get(orchestratorId).status === 'idle',
    'the orchestrator turn to finish',
  )
})

/**
 * Scripted orchestrator for a feature that runs to completion: start the
 * granted run, resume on the Host integration wake, record the overall review
 * as pass, then report `completed` to the authorizing Session with the
 * same-tree send_message tool. Returns to the Host wake path with the same
 * grant (the Host never issues a second grant).
 */
function completingOrchestrator(feature, workspace, options = {}) {
  let phase = 'initial'
  let handledWakes = 0
  let grantId = ''
  let resumeAfterWait = true
  return async function* handler(turn) {
    const text = messageText(turn)
    const latest = lastMessageText(turn)
    grantId = /run grant ([A-Za-z0-9-]+)/u.exec(text)?.[1] ?? grantId
    assert.ok(grantId, `the orchestrator prompt names its grant for ${feature}`)
    const wakes = wakeMessagesOf(turn)
    if (wakes.length > handledWakes) {
      handledWakes = wakes.length
      yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
      return
    }
    if (phase === 'initial') {
      phase = 'running'
      yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
      return
    }
    if (phase === 'running' && latest.includes('suspended in waiting-integration')) {
      if (resumeAfterWait) {
        resumeAfterWait = false
        yield* emitText('waiting for the Host integration wake')
        return
      }
      throw new Error('the suspended run was not woken again')
    }
    // The Host refuses to complete the delegated run until the overall review
    // is recorded: answer its review hard check with one pass review.
    if (phase === 'running' && (latest.includes('waiting-review')
      || text.includes('SUPERAGENT_REVIEW_REQUIRED'))) {
      phase = 'review'
      yield* emitToolCall(REVIEW_TOOL, {
        action: 'record',
        feature,
        reviewer: 'orchestrator-review',
        verdict: 'pass',
        summary: 'The orchestrator reviewed the completed Task set against the spec.',
        findings: [],
      })
      return
    }
    if (phase === 'running') {
      assert.match(latest, /finished: completed/u, `the run finished completed for ${feature}: ${latest}`)
      phase = 'review'
      yield* emitToolCall(REVIEW_TOOL, {
        action: 'record',
        feature,
        reviewer: 'orchestrator-review',
        verdict: 'pass',
        summary: 'The orchestrator reviewed the completed Task set against the spec.',
        findings: [],
      })
      return
    }
    if (phase === 'review') {
      assert.match(latest, /Recorded overall review cycle 1/u)
      phase = 'report'
      yield* emitToolCall('send_message', {
        agent: 'lead',
        message: `SUPERAGENT_REPORT completed\nworkspace: ${workspace}\nfeature: ${feature}\ngrant: ${grantId}\nThe overall review verdict is pass.`,
      })
      return
    }
    if (phase === 'report') {
      assert.match(latest, /message delivered to agent lead/u)
      if (options.duplicateReport === true) {
        phase = 'duplicate'
        yield* emitToolCall('send_message', {
          agent: 'lead',
          message: `SUPERAGENT_REPORT completed\nworkspace: ${workspace}\nfeature: ${feature}\ngrant: ${grantId}\nThe overall review verdict is pass (duplicate report).`,
        })
        return
      }
      phase = 'done'
      yield* emitText('reported completed to the controller')
      return
    }
    if (phase === 'duplicate') {
      assert.match(latest, /message delivered to agent lead/u)
      phase = 'done'
      yield* emitText('reported the duplicate completed report to the controller')
      return
    }
    yield* emitText('orchestrator finished')
  }
}

test('a feature that passed review is reported to the human and the batch advances to the next ready item, then ends; duplicates are idempotent', async () => {
  const controller = await ensureController()
  const bound = await createBoundWorkspace('report-advance')
  await seedReadyFeature(bound.workspace, 'alpha')
  await seedReadyFeature(bound.workspace, 'beta')

  const humanReports = []
  orchestratorHandlers.set('alpha', completingOrchestrator('alpha', bound.workspace, { duplicateReport: true }))
  orchestratorHandlers.set('beta', completingOrchestrator('beta', bound.workspace))

  let activeBatchId
  let handledNext = false
  let handledEnd = false
  let handledReports
  let pendingHumanReport
  controllerHandler = async function* (options) {
    const all = messageText(options)
    const reports = reportMessagesOf(options)
    if (handledReports === undefined) handledReports = reports.length
    if (reports.length > handledReports) {
      handledReports = reports.length
      yield* emitToolCall(PORTFOLIO_TOOL, { action: 'batch_advance', batchId: activeBatchId })
      return
    }
    if (!handledNext) {
      const match = /Next pending ready item of batch \S+: (\S+) (\S+) \(item /u.exec(all)
      if (match !== null) {
        handledNext = true
        const feature = match[2]
        pendingHumanReport = `Overall review passed; continuing to ${feature}.`
        yield* emitToolCall(PORTFOLIO_TOOL, {
          action: 'batch_open',
          batchId: activeBatchId,
          items: [{ workspace: match[1], feature, plan: [runPlan(feature, '01')] }],
        })
        return
      }
    }
    if (pendingHumanReport !== undefined && /started \d+ item\(s\)/u.test(all)) {
      const report = pendingHumanReport
      pendingHumanReport = undefined
      humanReports.push(report)
      yield* emitText(report)
      return
    }
    if (!handledEnd && all.includes('ended: no pending item remains')) {
      handledEnd = true
      humanReports.push('The overall review passed and the batch ended.')
      yield* emitText('The overall review passed and the batch ended.')
      return
    }
    yield* emitText('Portfolio Controller ready.')
  }

  await invokeWorkspaceBatch(controller)
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [
      { workspace: bound.workspace, feature: 'alpha' },
      { workspace: bound.workspace, feature: 'beta' },
    ],
  })
  assert.equal(authorized.isError, false, authorized.text)
  activeBatchId = authorized.result.value.batch.id
  const opened = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_open',
    batchId: activeBatchId,
    items: [{ workspace: bound.workspace, feature: 'alpha', plan: [runPlan('alpha', '01')] }],
  })
  assert.equal(opened.isError, false, opened.text)
  assert.equal(opened.result.value.batch.items.find(item => item.feature === 'alpha').status, 'started')
  assert.equal(opened.result.value.batch.items.find(item => item.feature === 'beta').status, 'pending')

  // alpha completes on its own → the orchestrator records the overall review
  // pass → its same-tree report wakes the controller → the controller reports
  // to the human and opens beta, the next pending item of the batch.
  await waitUntil(
    async () => {
      const stored = await readBatchFile()
      const batch = stored.batches[activeBatchId]
      return batch.items.find(item => item.feature === 'beta')?.status === 'started'
    },
    'the controller to advance the batch from alpha to beta',
  )

  await waitUntil(
    async () => {
      const stored = await readBatchFile()
      const batch = stored.batches[activeBatchId]
      return typeof batch.endedAt === 'string'
        && batch.items.every(item => typeof item.reviewPassedAt === 'string')
    },
    'both features to pass review and the batch to end',
  )
  const finalStatus = await batchStatus(controller, activeBatchId)
  assert.equal(finalStatus.isError, false, finalStatus.text)
  const finalBatch = finalStatus.result.value.batches[0]
  assert.equal(finalBatch.items.every(item => item.status === 'completed'), true, JSON.stringify(finalBatch.items))
  assert.equal(finalBatch.items.every(item => typeof item.reviewPassedAt === 'string'), true)
  assert.equal(typeof finalBatch.endedAt, 'string', 'the batch ended when no pending item remained')
  await waitUntil(
    () => humanReports.some(report => report.includes('batch ended')),
    'the controller to report the batch end to the human',
  )
  assert.ok(
    humanReports.some(report => report.includes('Overall review passed')),
    'the controller reported the review pass to the human',
  )
  assert.ok(humanReports.some(report => report.includes('batch ended')))
  const controllerLog = await ctx.sessionQuery.readSession(controllerSessionId)
  const assistantTexts = controllerLog.events
    .filter(event => event.type === 'assistant/message')
    .map(event => Array.isArray(event.data?.message?.content)
      ? event.data.message.content.filter(block => block?.type === 'text').map(block => block.text).join('')
      : '')
  assert.ok(assistantTexts.some(text => text.includes('Overall review passed')),
    'the controller actually replied to the human with the passing review')
  assert.ok(assistantTexts.some(text => text.includes('batch ended')),
    'the controller actually replied to the human that the batch ended')

  const alpha = finalBatch.items.find(item => item.feature === 'alpha')
  const beta = finalBatch.items.find(item => item.feature === 'beta')
  assert.equal(typeof alpha.grantId, 'string')
  assert.equal(typeof beta.grantId, 'string')
  assert.notEqual(alpha.grantId, beta.grantId, 'each advanced item gets its own grant')
  assert.ok(alpha.orchestrator !== beta.orchestrator, 'the next feature gets its own orchestrator')

  // Duplicate reports and duplicate advances change nothing: no newly passed
  // item is reported again, no item is opened again, the batch stays ended.
  const storedBefore = await readBatchFile()
  const repeated = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_advance',
    batchId: activeBatchId,
  })
  assert.equal(repeated.isError, false, repeated.text)
  assert.deepEqual(repeated.result.value.newlyPassed, [])
  assert.equal(repeated.result.value.ended, true)
  assert.equal(repeated.result.value.next, undefined)
  const reopened = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_open',
    batchId: activeBatchId,
    items: [{ workspace: bound.workspace, feature: 'beta', plan: [runPlan('beta', '01')] }],
  })
  assert.equal(reopened.isError, false, reopened.text)
  assert.match(reopened.text, /no pending item to open/u)
  const storedAfter = await readBatchFile()
  assert.deepEqual(storedAfter.batches[activeBatchId].items, storedBefore.batches[activeBatchId].items,
    'a duplicate advance reports and opens nothing')
  assert.equal(storedAfter.batches[activeBatchId].endedAt, storedBefore.batches[activeBatchId].endedAt)
  const snapshot = await ctx.sessionQuery.readSession(controllerSessionId)
  const reportEvents = snapshot.events
    .filter(event => event.type === 'user/message')
    .map(event => Array.isArray(event.data?.content)
      ? event.data.content.filter(block => block?.type === 'text').map(block => block.text).join('')
      : '')
    .filter(text => text.includes('SUPERAGENT_REPORT completed'))
  assert.equal(reportEvents.filter(text => text.includes('feature: alpha')).length, 2,
    'the duplicate completed report from alpha reached the controller')
  assert.equal(reportEvents.filter(text => text.includes('feature: beta')).length, 1)
})


test('a feature waiting for a human does not stop the others; the controller aggregates and surfaces its need_you item across Workspaces', async () => {
  const controller = await ensureController()
  const first = await createBoundWorkspace('report-need-a')
  const second = await createBoundWorkspace('report-need-b')
  await seedReadyFeature(first.workspace, 'blocked-one')
  await seedReadyFeature(second.workspace, 'continues')
  // A person-stage ticket in the other Workspace makes the aggregate read
  // meaningfully cross-Workspace: both Workspaces have a need_you row.
  await writeTicket(
    second.workspace,
    'waits-elsewhere',
    '01-wait.md',
    '# 01: Waits for a person\n\n**What to build:** Wait for a person.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n\n**Execution:** blocked\n',
  )

  workerBehaviors['blocked-one/01'] = {
    reports: [report({
      status: 'blocked',
      artifacts: [],
      verification: [],
      unresolved: ['Which color should the header be?'],
      continuation: 'The Worker stopped at the header color choice and needs a human answer.',
    })],
  }

  let blockedPhase = 'initial'
  let blockedWakes = 0
  orchestratorHandlers.set('blocked-one', async function* (options) {
    const text = messageText(options)
    const latest = lastMessageText(options)
    const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(text)?.[1]
    assert.ok(grantId)
    const wakes = wakeMessagesOf(options)
    if (wakes.length > blockedWakes) {
      blockedWakes = wakes.length
      yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
      return
    }
    if (blockedPhase === 'initial') {
      blockedPhase = 'running'
      yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
      return
    }
    if (blockedPhase === 'running') {
      if (latest.includes('suspended in waiting-integration')) {
        yield* emitText('waiting for the Host integration wake')
        return
      }
      assert.match(latest, /finished: stopped \(task-blocked\)/u,
        `the Worker's blocked Report stopped the run for this feature: ${latest}`)
      blockedPhase = 'report'
      yield* emitToolCall('send_message', {
        agent: 'lead',
        message: `SUPERAGENT_REPORT need-human\nworkspace: ${first.workspace}\nfeature: blocked-one\ngrant: ${grantId}\nTask blocked-one/01 waits for a human: which color should the header be?`,
      })
      return
    }
    if (blockedPhase === 'report') {
      assert.match(latest, /message delivered to agent lead/u)
      blockedPhase = 'done'
      yield* emitText('reported need-human to the controller')
      return
    }
    yield* emitText('orchestrator finished')
  })
  orchestratorHandlers.set('continues', completingOrchestrator('continues', second.workspace))

  const humanSurfaced = []
  let needYouHandled = false
  let needHumanHandled = false
  let needHumanBaseline
  controllerHandler = async function* (options) {
    const all = messageText(options)
    const reports = reportMessagesOf(options)
    const needHumanCount = reports.filter(text => text.includes('SUPERAGENT_REPORT need-human')).length
    if (needHumanBaseline === undefined) needHumanBaseline = needHumanCount
    if (!needHumanHandled && needHumanCount > needHumanBaseline) {
      needHumanHandled = true
      yield* emitToolCall(PORTFOLIO_TOOL, { action: 'need_you' })
      return
    }
    if (!needYouHandled && all.includes('person-stage ticket(s) across')) {
      needYouHandled = true
      const line = all.split('\n').find(text => text.includes('person-stage ticket(s) across')) ?? ''
      humanSurfaced.push(line)
      yield* emitText(`Needs you: ${line}`)
      return
    }
    yield* emitText('Portfolio Controller ready.')
  }

  await invokeWorkspaceBatch(controller)
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [
      { workspace: first.workspace, feature: 'blocked-one' },
      { workspace: second.workspace, feature: 'continues' },
    ],
  })
  assert.equal(authorized.isError, false, authorized.text)
  const batchId = authorized.result.value.batch.id
  const opened = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_open',
    batchId,
    items: [
      { workspace: first.workspace, feature: 'blocked-one', plan: [runPlan('blocked-one', '01')] },
      { workspace: second.workspace, feature: 'continues', plan: [runPlan('continues', '01')] },
    ],
  })
  assert.equal(opened.isError, false, opened.text)
  assert.equal(opened.result.value.batch.items.every(item => item.status === 'started'), true)

  // The blocked feature reports need-human and the controller reads the
  // aggregated need_you list; meanwhile the other feature keeps running and
  // completes on its own.
  await waitUntil(() => humanSurfaced.length > 0, 'the controller to surface the need_you item')
  assert.ok(
    humanSurfaced.some(text => text.includes(first.workspace) && text.includes('blocked-one')),
    `the controller surfaced the blocked feature across Workspaces: ${JSON.stringify(humanSurfaced)}`,
  )

  const finalBatch = await waitForBatchTerminal(controller, batchId, 'the continuing feature to finish')
  const blockedItem = finalBatch.items.find(item => item.feature === 'blocked-one')
  const continuing = finalBatch.items.find(item => item.feature === 'continues')
  assert.equal(blockedItem.status, 'stopped')
  assert.equal(blockedItem.stopReason, 'task-blocked')
  assert.equal(continuing.status, 'completed', 'the other feature kept running and completed while one feature needed a human')

  // The aggregate need_you read is derived and names the Workspace and what it
  // waits for; it is not limited to the controller's working directory.
  const needYou = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.ok(needYou.result.value.tasks.some(row => (
    row.workspace === first.workspace
    && row.feature === 'blocked-one'
    && row.waitsFor === 'blocked'
  )), `the aggregate need_you read includes the blocked feature: ${needYou.text}`)
  assert.ok(needYou.result.value.tasks.some(row => (
    row.workspace === second.workspace && row.feature === 'waits-elsewhere' && row.waitsFor === 'blocked'
  )), `the aggregate need_you read includes the other Workspace: ${needYou.text}`)
  assert.equal(needYou.result.value.tasks.some(row => row.feature === 'continues'), false,
    'the finished feature is not a person-stage need_you row')
})
