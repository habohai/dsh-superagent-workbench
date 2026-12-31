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
  lastUserNotificationCard, latestNotificationGrantId,
  integrationWakeGrantId, integrationWakeMessagesOf, notificationCardOf, notificationCardsOf,
  emitText,
  emitToolCall,
  report,
  runPlan,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const RUN_TOOL = 'superagent_run'
const TASK_TOOL = 'superagent_task'
const PORTFOLIO_TOOL = 'superagent_portfolio'
const REVIEW_TOOL = 'superagent_review'

let host
let ctx
let pluginModule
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

function lastMessageText(options) {
  const messages = options.messages ?? []
  return messages.length === 0 ? '' : messageText({ messages: [messages.at(-1)] })
}

/** The orchestrator's initial matter text, without the generic DSH reminder. */
function initialMatterText(options) {
  return (options.messages ?? [])
    .filter(message => message.role === 'user')
    .map(message => messageText({ messages: [message] }))
    .find(text => text.includes('# Superagent Run Orchestrator')) ?? ''
}

/** Delivered report messages (Host messages, not the controller's own prompt). */
function reportMessagesOf(options) {
  return (options.messages ?? [])
    .filter(message => message.role === 'user')
    .map(message => messageText({ messages: [message] }))
    .filter(text => /SUPERAGENT_REPORT (?:completed|need-human|failed)/u.test(text))
    .filter(text => !text.includes('<skill_content'))
}

function wakeMessagesOf(options) {
  return integrationWakeMessagesOf(options)
}

function eventText(event) {
  const content = event.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block?.type === 'text').map(block => block.text).join('')
}

/** Host-delivered orchestrator reports in one Session log. */
function hostReportsOf(agent) {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message'
      && event.data?.source?.kind === 'superagent-orchestrator-report')
    .map(event => ({
      source: event.data.source,
      text: eventText(event),
      card: JSON.parse(eventText(event)),
    }))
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

async function grantAllRunAuthority() {
  const { PortfolioRunAuthorityStore, grantPortfolioRunAuthority } = await import(
    pathToFileURL(join(host.workspace, 'lib', 'portfolio-run-authority.js')).href
  )
  await new PortfolioRunAuthorityStore().run(async (state) => {
    grantPortfolioRunAuthority(state, { scope: { kind: 'all' }, grantedBy: 'human:test' })
  })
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

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

before(async () => {
  host = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
`,
  })
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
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

/**
 * Scripted orchestrator for a feature that runs to completion: start the
 * granted run, resume on the Host integration wake, record the overall review
 * as pass, then end its final answer with the `SUPERAGENT_REPORT` line the Host
 * parses. It never calls a messaging tool because the Host does not grant one.
 */
function completingOrchestrator(feature, workspace, options = {}) {
  let phase = 'initial'
  let handledWakes = 0
  let grantId = ''
  let resumeAfterWait = true
  return async function* handler(turn) {
    const text = messageText(turn)
    const latest = lastMessageText(turn)
    grantId = latestNotificationGrantId(turn) ?? /run grant ([A-Za-z0-9-]+)/u.exec(text)?.[1] ?? grantId
    assert.ok(grantId, `the orchestrator prompt names its grant for ${feature}`)
    const toolNames = (turn.tools ?? []).map(tool => tool.name)
    assert.equal(
      toolNames.includes('send_message'),
      false,
      'the orchestrator has no messaging tool; reporting must work without one',
    )
    const matter = initialMatterText(turn)
    assert.match(matter, /final answer/u, 'the prompt explains that the Host reads the final answer')
    assert.equal(matter.includes('send_message'), false, 'the prompt never names a messaging tool')
    assert.match(matter, /SUPERAGENT_REPORT completed/u)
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
      || lastUserNotificationCard(options)?.k === 'orchestrator-review')) {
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
      phase = 'done'
      if (options.missingReport === true) {
        yield* emitText('The run and its overall review finished, but I forgot the marker line.')
        return
      }
      yield* emitText([
        'SUPERAGENT_REPORT completed',
        `workspace: ${workspace}`,
        `feature: ${feature}`,
        `grant: ${grantId}`,
        'The overall review verdict is pass.',
      ].join('\n'))
      return
    }
    yield* emitText('orchestrator finished')
  }
}

/** Scripted orchestrator whose run stops at a blocked Worker and reports `failed`. */
function failingOrchestrator(feature, workspace) {
  let phase = 'initial'
  let handledWakes = 0
  let grantId = ''
  return async function* handler(turn) {
    const text = messageText(turn)
    const latest = lastMessageText(turn)
    grantId = latestNotificationGrantId(turn) ?? /run grant ([A-Za-z0-9-]+)/u.exec(text)?.[1] ?? grantId
    assert.ok(grantId)
    assert.equal((turn.tools ?? []).some(tool => tool.name === 'send_message'), false)
    assert.equal(initialMatterText(turn).includes('send_message'), false)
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
    if (phase === 'running') {
      assert.match(latest, /finished: stopped \(task-blocked\)/u, latest)
      phase = 'done'
      yield* emitText([
        'SUPERAGENT_REPORT failed',
        `workspace: ${workspace}`,
        `feature: ${feature}`,
        `grant: ${grantId}`,
        'The Worker stopped blocked on Task 01; a person must re-authorize or retry.',
      ].join('\n'))
      return
    }
    yield* emitText('orchestrator idle')
  }
}

test('a feature that passed review is reported to the human and the batch advances; the Host records the report on the batch', async () => {
  const controller = await ensureController()
  const observer = ctx.get('superagentNotifyObserver')
  assert.ok(observer, 'the plugin installed the notification observer')
  const observedBatchAdvances = []
  const rawObserveBatchAdvance = observer.observeBatchAdvance
  observer.observeBatchAdvance = async function (input) {
    observedBatchAdvances.push({
      batchId: input.batchId,
      passed: input.newlyPassed.map(item => item.feature),
    })
    return await rawObserveBatchAdvance.call(this, input)
  }
  const bound = await createBoundWorkspace('report-advance')
  await seedReadyFeature(bound.workspace, 'alpha')
  await seedReadyFeature(bound.workspace, 'beta')

  const humanReports = []
  orchestratorHandlers.set('alpha', completingOrchestrator('alpha', bound.workspace))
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
  // pass and ends with the SUPERAGENT_REPORT line → the Host parses it and
  // wakes the controller → the controller reports to the human and opens beta.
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
  // The Host parsed the orchestrator's final-answer report and recorded it on
  // the batch item before the controller advanced the item.
  for (const item of finalBatch.items) {
    assert.equal(item.reportState, 'completed', `the Host recorded the completed report on ${item.feature}`)
    assert.equal(typeof item.reportedAt, 'string')
  }
  await waitUntil(
    () => humanReports.some(report => report.includes('batch ended')),
    'the controller to report the batch end to the human',
  )
  assert.ok(
    humanReports.some(report => report.includes('Overall review passed')),
    'the controller reported the review pass to the human',
  )

  await waitUntil(
    () => hostReportsOf(controller).filter(report => report.text.includes('SUPERAGENT_REPORT completed')).length >= 2,
    'the Host to deliver both completed reports to the Controller',
  )
  const controllerReports = hostReportsOf(controller)
  assert.ok(controllerReports.some(report => report.card.a.st === 'completed'
    && report.card.a.f === 'alpha'), 'the Host delivered alpha\'s report card to the Controller')
  assert.ok(controllerReports.some(report => report.card.a.st === 'completed'
    && report.card.a.f === 'beta'), 'the Host delivered beta\'s report card to the Controller')
  assert.ok(controllerReports.every(report => report.card.k === 'orchestrator-report'
    && report.card.v === 1), 'every delivered report is one compact Host notification card')
  assert.ok(controllerReports.every(report => report.source.form === 'notice'))
  assert.ok(controllerReports.every(report => report.source.state === 'completed'))
  assert.ok(controllerReports.every(report => typeof report.source.grantId === 'string'))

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

  // Repeated advances change nothing: no newly passed item is reported again,
  // no item is opened again, the batch stays ended.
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
    .filter(event => event.type === 'user/message'
      && event.data?.source?.kind === 'superagent-orchestrator-report')
    .map(event => JSON.parse(eventText(event)))
  assert.equal(reportEvents.filter(card => card.a.f === 'alpha' && card.a.st === 'completed').length, 1,
    'alpha\'s completed report reached the controller exactly once')
  assert.equal(reportEvents.filter(card => card.a.f === 'beta' && card.a.st === 'completed').length, 1)

  // The batch_advance call site handed the transient newlyPassed rows to the
  // notification observer once per real pass; the repeated advance above
  // reported no newlyPassed and therefore called it no further time.
  assert.deepEqual(observedBatchAdvances, [
    { batchId: activeBatchId, passed: ['alpha'] },
    { batchId: activeBatchId, passed: ['beta'] },
  ], 'each real advance submits its newlyPassed facts to the notification observer')
  observer.observeBatchAdvance = rawObserveBatchAdvance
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
    const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(text)?.[1]
    assert.ok(grantId)
    assert.equal((options.tools ?? []).some(tool => tool.name === 'send_message'), false)
    assert.equal(initialMatterText(options).includes('send_message'), false)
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
      blockedPhase = 'done'
      yield* emitText([
        'SUPERAGENT_REPORT need-human',
        `workspace: ${first.workspace}`,
        'feature: blocked-one',
        `grant: ${grantId}`,
        'Task blocked-one/01 waits for a human: which color should the header be?',
      ].join('\n'))
      return
    }
    yield* emitText('orchestrator idle')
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
  await waitUntil(
    () => hostReportsOf(controller).some(report => report.card.a.st === 'need-human'
      && report.card.a.f === 'blocked-one'),
    'the Host to deliver the need-human report to the Controller',
  )
  const controllerReports = hostReportsOf(controller)
  assert.ok(controllerReports.some(report => report.card.a.st === 'need-human'
    && report.card.a.f === 'blocked-one'), 'the Host delivered the need-human report card')
  assert.equal(controllerReports.some(report => report.text.includes('send_message')), false)

  await waitForBatchTerminal(controller, batchId, 'the continuing feature to finish')
  // The Host records the parsed report on the activation teardown, so wait for
  // both report markers before asserting the batch snapshot.
  await waitUntil(async () => {
    const current = await batchStatus(controller, batchId)
    const items = current.result.value.batches[0].items
    return items.find(item => item.feature === 'blocked-one')?.reportState === 'need-human'
      && items.find(item => item.feature === 'continues')?.reportState === 'completed'
  }, 'the Host to record both reports on the batch items')
  const finalBatch = (await batchStatus(controller, batchId)).result.value.batches[0]
  const blockedItem = finalBatch.items.find(item => item.feature === 'blocked-one')
  const continuing = finalBatch.items.find(item => item.feature === 'continues')
  assert.equal(blockedItem.status, 'stopped')
  assert.equal(blockedItem.stopReason, 'task-blocked')
  assert.equal(blockedItem.reportState, 'need-human', 'the Host recorded the need-human report on the batch item')
  assert.equal(continuing.status, 'completed', 'the other feature kept running and completed while one feature needed a human')
  assert.equal(continuing.reportState, 'completed')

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

test('a controller-delegated run delivers its final-answer report to the Portfolio Controller', async () => {
  const bound = await createBoundWorkspace('report-main-recipient')
  await seedReadyFeature(bound.workspace, 'direct')
  orchestratorHandlers.set('direct', completingOrchestrator('direct', bound.workspace))

  const controller = await ensureController()
  await grantAllRunAuthority()
  const delegated = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: bound.workspace,
    feature: 'direct',
    plan: [runPlan('direct', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const grantId = delegated.result.value.grantId

  await waitUntil(
    () => hostReportsOf(controller).some(report => report.source.grantId === grantId && report.text.includes('SUPERAGENT_REPORT completed')),
    'the Host to deliver the orchestrator report to the Portfolio Controller',
  )
  const reports = hostReportsOf(controller).filter(report => report.source.grantId === grantId)
  assert.equal(reports.length, 1, 'the controller receives the one report of its delegate')
  const text = reports[0].text
  const card = reports[0].card
  // The body is one compact card, not the old multi-line report payload.
  assert.equal(card.v, 1)
  assert.equal(card.k, 'orchestrator-report')
  assert.equal(card.a.st, 'completed')
  assert.equal(card.a.ws, bound.workspace)
  assert.equal(card.a.f, 'direct')
  assert.equal(card.a.g, grantId)
  assert.match(card.p, /^SUPERAGENT_REPORT completed/u)
  assert.match(card.n, /overall review passed/u, 'the card next step states the passing verdict')
  assert.deepEqual(card.r, { t: 'superagent_run', a: 'status', w: bound.workspace, f: 'direct' })
  assert.ok(card.n.length > 0, 'the card names the next step of the authorizing Session')
  assert.equal(text.includes('send_message'), false, 'the delivered report never depends on a messaging tool')
  assert.equal(reports[0].source.state, 'completed')
  assert.equal(reports[0].source.grantId, grantId)
  assert.equal(reports[0].source.form, 'notice')
})

test('a final answer without a report line records the orchestrator-report-missing need_you row with the closing text', async () => {
  const bound = await createBoundWorkspace('report-missing')
  await seedReadyFeature(bound.workspace, 'silent')
  orchestratorHandlers.set('silent', completingOrchestrator('silent', bound.workspace, { missingReport: true }))

  const controller = await ensureController()
  await grantAllRunAuthority()
  const delegated = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: bound.workspace,
    feature: 'silent',
    plan: [runPlan('silent', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const grantId = delegated.result.value.grantId

  await waitUntil(async () => {
    const rows = await pluginModule.readOrchestratorFailures(bound.workspace)
    return rows.some(row => row.feature === 'silent' && row.kind === 'report-missing')
  }, 'the Host to record the missing orchestrator report')

  const failures = (await pluginModule.readOrchestratorFailures(bound.workspace))
    .filter(row => row.feature === 'silent' && row.kind === 'report-missing')
  assert.equal(failures.length, 1)
  assert.equal(failures[0].grantId, grantId)
  assert.match(failures[0].message, /orchestrator-report-missing/u)
  assert.match(failures[0].message, /I forgot the marker line/u, 'the record carries the actual closing text')

  const needYou = await callTool(ctx, bound.agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const row = needYou.result.value.tasks.find(task => task.id === 'orchestrator-report-missing:silent')
  assert.ok(row, 'need-you carries the derived orchestrator-report-missing row')
  assert.equal(row.stage, 'person')
  assert.equal(row.waitsFor, 'blocked')
  assert.match(row.title, /Orchestrator report missing for feature silent/u)
  assert.match(row.title, /I forgot the marker line/u)
  assert.match(needYou.text, /orchestrator-report-missing:silent/u)

  assert.equal(
    hostReportsOf(controller).some(report => report.source.grantId === grantId && report.text.includes('SUPERAGENT_REPORT')),
    false,
    'a missing report dispatches nothing to the Portfolio Controller',
  )
})

test('a failed orchestrator report is parsed and delivered to the Portfolio Controller as well', async () => {
  const bound = await createBoundWorkspace('report-failed')
  await seedReadyFeature(bound.workspace, 'failing')
  workerBehaviors['failing/01'] = {
    reports: [report({
      status: 'blocked',
      artifacts: [],
      verification: [],
      unresolved: ['The header API is missing.'],
      continuation: 'The Worker stopped and needs a human decision.',
    })],
  }
  orchestratorHandlers.set('failing', failingOrchestrator('failing', bound.workspace))

  const controller = await ensureController()
  await grantAllRunAuthority()
  const delegated = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: bound.workspace,
    feature: 'failing',
    plan: [runPlan('failing', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const grantId = delegated.result.value.grantId

  await waitUntil(
    () => hostReportsOf(controller).some(report => report.source.grantId === grantId && report.source.state === 'failed'),
    'the Host to deliver the failed report to the Portfolio Controller',
  )
  const delivered = hostReportsOf(controller).find(candidate => candidate.source.grantId === grantId && candidate.source.state === 'failed')
  assert.ok(delivered)
  const failedCard = JSON.parse(delivered.text)
  assert.equal(failedCard.v, 1)
  assert.equal(failedCard.k, 'orchestrator-report')
  assert.equal(failedCard.a.st, 'failed')
  assert.equal(failedCard.a.f, 'failing')
  assert.equal(failedCard.a.g, grantId)
  assert.match(failedCard.p, /^SUPERAGENT_REPORT failed/u)
  assert.match(failedCard.n, /re-authorize or retry/u)
  assert.deepEqual(failedCard.r, {
    t: 'superagent_run', a: 'status', w: bound.workspace, f: 'failing',
  })
  assert.equal(delivered.source.form, 'notice')
})
