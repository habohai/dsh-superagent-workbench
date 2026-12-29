import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { callTool } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import {
  latestNotificationGrantId,
deferred,
  emitText,
  emitToolCall,
  runPlan,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'
import {
  BRIEF_TOOL,
  CONTEXT_TOOL,
  INIT_TOOL,
  PACKET_TOOL,
  RECOVER_TOOL,
  REVIEW_TOOL,
  RUN_TOOL,
  TASK_TOOL,
  WORKER_TOOL,
  WORKSPACE_TOOL,
  chatUser,
  createBoundWorkspaceWithRepos,
  ctx,
  host,
  followupUser,
  grantModule,
  lastToolMessageText,
  messageText,
  newAgent,
  nextProvider,
  orchestratorModule,
  registerAdapter,
  runModule,
  waitUntil,
  writeTicket,
} from './helpers/orchestrator-fixture.mjs'

/** Host-delivered orchestrator report messages in one Session log. */
function hostReportsOf(agent) {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message'
      && event.data?.source?.kind === 'superagent-orchestrator-report')
    .map(event => {
      const content = event.data?.content
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter(block => block?.type === 'text').map(block => block.text).join('')
          : ''
      return { source: event.data.source, text }
    })
}

/** The compact Host notification card one model-facing message carries, if any. */
function notificationCardOf(options) {
  const text = messageText(options)
  const start = text.lastIndexOf('{"v":1')
  if (start < 0) return undefined
  try {
    return JSON.parse(text.slice(start).trim())
  } catch {
    return undefined
  }
}

/** Every compact Host notification card sent to one Session, oldest first. */
function notificationCardsOf(options) {
  return (options.messages ?? [])
    .filter(message => message.role === 'user')
    .map(message => notificationCardOf({ messages: [message] }))
    .filter(card => card !== undefined)
}

/** The last start card of one request, which names the grant the Host woke. */
function startCardOf(options) {
  return notificationCardsOf(options).filter(card => card.k === 'orchestrator-start').at(-1)
}

test('delegate returns immediately with the orchestrator and grant identity; the Domain Lead keeps chatting while the orchestrator runs the same loop and integrates', async () => {
  const provider = nextProvider('lifecycle')
  // The Worker's gate keeps the run in flight while the Domain Lead chats.
  const workerGate = deferred()
  const gatedWorker = scriptedWorker({ 'demo/01': { gates: [workerGate.promise] } })
  let orchestratorStep = 0
  let handledWakes = 0
  let reviewRecorded = false
  let runGrantId = ''
  const director = {
    worker: gatedWorker,
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      // The Host wakes the suspended orchestrator Session with a message when
      // an integration queue request finishes. The scripted model answers each
      // wake by calling superagent_run start again under the SAME grant.
      const wakeMessages = (options.messages ?? []).filter(message => message.role === 'user'
        && messageText({ messages: [message] }).includes('integration queue request'))
      if (wakeMessages.length > handledWakes) {
        handledWakes = wakeMessages.length
        const card = notificationCardOf({ messages: [wakeMessages.at(-1)] })
        assert.ok(card, 'the Host wake is one compact notification card')
        assert.equal(card.k, 'orchestrator-integration-wake')
        assert.equal(card.v, 1)
        assert.equal(card.a.g, runGrantId, 'the card carries the same run grant')
        assert.equal(card.a.ws, card.r.w)
        assert.deepEqual(card.r, { t: 'superagent_run', a: 'status', w: card.a.ws, f: 'demo' })
        assert.ok(card.p.includes('waiting-integration'), 'the card says the run is still suspended')
        assert.ok(card.n.includes('superagent_run'), 'the card names the tool to call next')
        assert.ok(card.n.includes('Do not issue a new grant'), 'the card names the next step')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId: card.a.g })
        return
      }
      if (orchestratorStep === 0) {
        orchestratorStep = 1
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      // The Host refuses to complete a delegated run until the overall review
      // is recorded, so the orchestrator answers the Host prompt here.
      if (!reviewRecorded && lastToolMessageText(options).includes('waiting-review')) {
        reviewRecorded = true
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'pass',
          summary: 'The orchestrator reviewed the completed Task set against the spec.',
        })
        return
      }
      yield* emitText('orchestrator finished')
    },
  }
  const { mainCalls, orchestratorCalls } = registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-e2e', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  const requirement = join(workspace, 'repo-a')

  await followupUser(agent, 'run this feature')
  assert.equal(mainCalls.length, 1)
  const controller = await ensureTestController(ctx, host, provider)

  const plan = [runPlan('demo', '01')]
  const delegateStarted = Date.now()
  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan,
  })
  const delegateElapsed = Date.now() - delegateStarted
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value
  assert.equal(value.action, 'delegate')
  assert.equal(value.status, 'delegated')
  assert.equal(value.workspace, workspace)
  assert.equal(value.feature, 'demo')
  assert.equal(value.authorizedBy, String(controller.id))
  assert.ok(value.orchestrator, 'the delegate result names the orchestrator Session')
  assert.notEqual(value.orchestrator, String(controller.id), 'the orchestrator is a separate Session')
  assert.equal(value.orchestratorName, orchestratorModule.orchestratorSessionName('demo', value.orchestrator))
  assert.ok(value.grantId, 'the delegate result names the grant')
  runGrantId = value.grantId
  assert.ok(delegateElapsed < 3000, `delegate returns before the run finishes (${delegateElapsed}ms)`)

  // This ticket was already pending (no draft -> pending finalisation ran), so
  // there was no fixed orchestrator before the delegate: the on-demand
  // fallback records one and uses it.
  const fixed = await orchestratorModule.readFixedOrchestrator(workspace, 'demo')
  assert.ok(fixed, 'delegate records a fixed orchestrator for a feature that has none yet')
  assert.equal(fixed.sessionId, value.orchestrator, 'the recorded Session is the delegated orchestrator')
  assert.equal(fixed.name, value.orchestratorName, 'the on-demand fallback pins the name the first delegate uses')
  assert.ok(fixed.spawnedAt, 'the on-demand record notes the first spawn')

  const grant = (await new grantModule.RunGrantStore().read()).grants[value.grantId]
  assert.equal(grant?.orchestrator, value.orchestrator, 'the grant is bound to the orchestrator Session')
  assert.equal(grant?.authorizedBy, String(controller.id))

  // Every plugin tool plus the read-only tools is reachable through the same
  // Host adapter except that the worker is gated: the run cannot be finished.
  await waitUntil(() => orchestratorStep === 1, 'the orchestrator to call superagent_run')
  // Capture the live orchestrator now: once its activation settles the Host
  // removes the child Session from the agent registry, so a post-run lookup is
  // a race. The captured Session carries the identity facts asserted below.
  const orchestratorAgent = ctx.agents.get(value.orchestrator)
  assert.ok(orchestratorAgent, 'the orchestrator Session exists')
  // The orchestrator Session is cold-resumed by the Host wake message after a
  // suspension, so its live identity/policy facts are asserted while it is
  // still the exact live Agent (a later wake creates a new live Agent).
  assert.equal(ctx.subagents.namesOf(orchestratorAgent).self, value.orchestratorName)
  const visible = ctx.tools.getAll(orchestratorAgent).map(tool => tool.name)
  for (const allowed of ['read', 'glob', 'grep', RUN_TOOL, TASK_TOOL, PACKET_TOOL, WORKER_TOOL, REVIEW_TOOL]) {
    assert.ok(visible.includes(allowed), `orchestrator sees ${allowed}: ${visible.join(', ')}`)
  }
  for (const denied of [
    'write', 'edit', 'apply_patch', 'bash', 'subagent', 'skill',
    CONTEXT_TOOL, BRIEF_TOOL, RECOVER_TOOL, INIT_TOOL, WORKSPACE_TOOL,
  ]) {
    assert.equal(visible.includes(denied), false, `orchestrator does not see ${denied}`)
  }
  const ticketDuringRun = await readFile(ticketPath, 'utf8')
  assert.equal(ticketDuringRun.includes('**Execution:** done'), false)

  // The Domain Lead is free: it can hold another human conversation while the
  // orchestrator's run is still waiting on its gated Worker.
  await chatUser(agent, 'what is the orchestrator doing?')
  assert.ok(mainCalls.length >= 2, 'the Domain Lead answered while the run was still in flight')
  assert.equal(
    agent.session.snapshotEvents()
      .some(event => event.type === 'assistant/message'
        && JSON.stringify(event.data).includes('main acknowledged')),
    true,
    'the Domain Lead kept chatting with the human',
  )

  workerGate.resolve()
  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed'
  }, 'the orchestrator run to complete')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:done; 2:done; 3:done$/m)
  assert.equal(
    await readFile(join(requirement, 'src', 'task-01.ts'), 'utf8'),
    'task demo/01 repo-a\n',
    'the orchestrator run integrated the Worker branch through the same loop',
  )

  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record?.grantId, value.grantId)
  assert.equal(record?.planningSessionId, String(controller.id), 'the run records the authorizing controller Session')
  assert.equal(record?.owner, value.orchestrator, 'the run state records the orchestrator as owner')
  assert.equal(record?.status, 'completed')
  // The run record is written just before finalize revokes the grant; wait
  // for that second write instead of racing it.
  let revoked
  await waitUntil(async () => {
    revoked = (await new grantModule.RunGrantStore().read()).grants[value.grantId]
    return revoked?.status === 'revoked'
  }, 'the terminal run to revoke the orchestrator grant')
  assert.equal(revoked?.status, 'revoked', 'the terminal run revokes the orchestrator grant')

  assert.equal(orchestratorAgent.session.header.origin, 'subagent')
  assert.equal(orchestratorAgent.session.header.parentSession, controller.id)
  assert.equal(orchestratorAgent.session.header.delegationDepth, 1)
  assert.equal(
    orchestratorAgent.session.header.agentPreset,
    agent.session.header.agentPreset,
    'the orchestrator joins the Domain Lead preset generation',
  )
  assert.equal(orchestratorCalls.length >= 1, true)
  assert.equal(orchestratorCalls[0].provider, provider, 'the orchestrator inherits the Domain Lead model route')
  assert.equal(orchestratorCalls[0].model, 'fake-model')

  // A successful run clears any orchestrator failure row for the feature.
  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.equal(
    needYou.result.value.tasks.some(task => String(task.id).startsWith('orchestrator-failure:')),
    false,
    'a healthy completed run leaves no orchestrator-failure row',
  )
})

test('the first finalised draft creates the named fixed orchestrator Session and a later delegate reuses it under a fresh grant', async () => {
  const provider = nextProvider('fixed-orchestrator-reuse')
  let activeGrantId = ''
  const startedGrants = new Set()
  const reviewedGrants = new Set()
  // The first-finalisation standby turn is held here so the test can observe
  // the live, named orchestrator Session before any delegate exists.
  const standbyGate = deferred()
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      // The restored fixed Session keeps its whole history, so a later delegate
      // appends its start card: the LAST card names the new grant.
      const cards = notificationCardsOf(options)
      const startCard = startCardOf(options)
      const standbyCard = cards.filter(card => card.k === 'orchestrator-standby').at(-1)
      const promptText = messageText(options)
      const promptGrantId = startCard?.a?.g ?? /run grant ([A-Za-z0-9-]+)/u.exec(promptText)?.[1]
      if (promptGrantId === undefined && standbyCard !== undefined) {
        // The Session was created at the feature's first finalisation, before
        // any run grant existed; it must stand by without calling a tool. The
        // standby prompt itself is one compact Host notification card.
        assert.equal(standbyCard.a.ws !== undefined, true)
        assert.equal(standbyCard.a.f, 'demo')
        assert.ok(standbyCard.n.includes('Do not call any tool'))
        assert.ok(standbyCard.p.includes('Superagent Run Orchestrator'))
        await standbyGate.promise
        yield* emitText('standing by for a run grant')
        return
      }
      if (promptGrantId !== undefined && !startedGrants.has(promptGrantId)) {
        startedGrants.add(promptGrantId)
        activeGrantId = promptGrantId
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId: promptGrantId })
        return
      }
      if (!reviewedGrants.has(activeGrantId) && lastToolMessageText(options).includes('waiting-review')) {
        reviewedGrants.add(activeGrantId)
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'pass',
          summary: 'The fixed orchestrator reviewed the completed Task set.',
        })
        return
      }
      yield* emitText(`SUPERAGENT_REPORT completed\nRun completed under grant ${activeGrantId}.`)
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-fixed-reuse', ['repo-a'], provider)
  const draft = (number, title) => ticketBody(number, title).replace('**Execution:** pending', '**Execution:** draft')
  await writeTicket(workspace, 'demo', '01-build-widget.md', draft('01', 'Build widget'))
  await writeTicket(workspace, 'demo', '02-build-second.md', draft('02', 'Build second'))
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')
  const controller = await ensureTestController(ctx, host, provider)

  // Finalising the feature's first draft ticket (draft -> pending) creates
  // the fixed orchestrator Session itself, before any delegate exists.
  const finalised = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/01',
    state: 'pending',
  })
  assert.equal(finalised.isError, false, finalised.text)
  const fixed = await orchestratorModule.readFixedOrchestrator(workspace, 'demo')
  assert.ok(fixed, 'the first finalisation records the feature fixed orchestrator')
  assert.ok(fixed.sessionId, 'the recorded fixed orchestrator carries a Session id')
  assert.equal(fixed.name, orchestratorModule.orchestratorSessionName('demo', fixed.sessionId),
    'the finalisation names the Session from its own fixed id, before any grant exists')
  assert.ok(fixed.spawnedAt, 'the first finalisation records the Session as actually materialised')
  assert.equal(
    (await orchestratorModule.readFixedOrchestrators()).some(row => row.workspace === workspace && row.sessionId === fixed.sessionId),
    true,
  )

  // The Session is live and named as a child of the Portfolio Controller
  // after finalisation, ahead of any delegate or run grant.
  const standbyAgent = ctx.agents.get(fixed.sessionId)
  assert.ok(standbyAgent, 'the first finalisation actually spawns the fixed orchestrator Session')
  assert.equal(ctx.subagents.namesOf(standbyAgent).self, fixed.name,
    'the live finalisation-created Session carries the fixed catalog name')
  const rowsAfterFinalisation = (await ctx.subagents.listDescendants(controller.id))
    .filter(row => row.kind === 'child' && row.depth === 1)
  assert.equal(rowsAfterFinalisation.length, 1, 'the controller catalog has the single finalisation-created orchestrator')
  assert.equal(rowsAfterFinalisation[0].id, fixed.sessionId)
  assert.equal(rowsAfterFinalisation[0].name, fixed.name)
  const grantsAfterFinalisation = Object.values((await new grantModule.RunGrantStore().read()).grants)
  assert.equal(grantsAfterFinalisation.filter(grant => grant.orchestrator === fixed.sessionId).length, 0,
    'creating the Session at finalisation issued no run grant')

  standbyGate.resolve()
  await waitUntil(() => ctx.agents.get(fixed.sessionId) === undefined, 'the finalisation standby turn to settle')

  const first = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(first.isError, false, first.text)
  const firstValue = first.result.value
  assert.equal(firstValue.orchestrator, fixed.sessionId, 'delegate takes the Session created at finalisation, not a fresh one')
  assert.equal(firstValue.orchestratorName, fixed.name, 'delegate reuses the name the first finalisation pinned')
  const firstGrant = (await new grantModule.RunGrantStore().read()).grants[firstValue.grantId]
  assert.equal(firstGrant?.orchestrator, fixed.sessionId, 'the grant points at the fixed orchestrator')
  assert.equal((await orchestratorModule.readFixedOrchestrator(workspace, 'demo')).spawnedAt, fixed.spawnedAt,
    'the delegate reuses the Session instead of spawning another and does not rewrite its spawn time')

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed'
  }, 'the first delegated run to complete')
  await waitUntil(async () => (await new grantModule.RunGrantStore().read()).grants[firstValue.grantId]?.status === 'revoked',
    'the first grant to be revoked at the terminal run')
  await waitUntil(() => ctx.agents.get(firstValue.orchestrator) === undefined, 'the fixed orchestrator to settle')
  assert.equal((await orchestratorModule.readFixedOrchestrator(workspace, 'demo')).sessionId, fixed.sessionId)

  // Finalising a later draft keeps the same fixed orchestrator Session.
  const secondFinalised = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/02',
    state: 'pending',
  })
  assert.equal(secondFinalised.isError, false, secondFinalised.text)
  assert.equal((await orchestratorModule.readFixedOrchestrator(workspace, 'demo')).sessionId, fixed.sessionId)

  const second = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '02')],
  })
  assert.equal(second.isError, false, second.text)
  const secondValue = second.result.value
  assert.equal(secondValue.orchestrator, firstValue.orchestrator, 'the second delegate reuses the same orchestrator Session id')
  assert.equal(secondValue.orchestratorName, firstValue.orchestratorName, 'the Session name is stable across runs')
  assert.notEqual(secondValue.grantId, firstValue.grantId, 'the second delegate still issues a fresh grant')
  const secondGrant = (await new grantModule.RunGrantStore().read()).grants[secondValue.grantId]
  assert.equal(secondGrant?.orchestrator, fixed.sessionId, 'the new grant points at the same fixed orchestrator')
  assert.notEqual(secondGrant?.status, 'revoked', 'the fresh grant is usable after the old one was revoked')

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed' && record?.grantId === secondValue.grantId
  }, 'the second delegated run to complete under the fresh grant')
  await waitUntil(async () => (await new grantModule.RunGrantStore().read()).grants[secondValue.grantId]?.status === 'revoked',
    'the second grant to be revoked at its terminal run')
  assert.match(
    await readFile(join(workspace, '.scratch', 'demo', 'issues', '02-build-second.md'), 'utf8'),
    /^\*\*Execution:\*\* done$/m,
    'the resumed orchestrator Session ran and integrated the second Ticket',
  )

  // Only one orchestrator Session exists in the controller catalog: the
  // second delegate continued the first Session instead of spawning another.
  const rows = (await ctx.subagents.listDescendants(controller.id))
    .filter(entry => entry.kind === 'child')
  const orchestrators = rows.filter(entry => entry.depth === 1)
  assert.equal(orchestrators.length, 1, `one orchestrator Session for the feature: ${orchestrators.map(row => row.name).join(', ')}`)
  assert.equal(orchestrators[0].id, firstValue.orchestrator)
  assert.equal(orchestrators[0].name, firstValue.orchestratorName)
  await waitUntil(() => ctx.agents.get(secondValue.orchestrator) === undefined, 'the reused orchestrator to settle')

  // Both reused delegate runs end with a valid SUPERAGENT_REPORT. DSH's
  // sendMessage cold resume restores the orchestrator with parent delivery, so
  // before the fix its automatic subagent-settled notice (carrying the whole
  // closing report) was queued just ahead of the Host's report. The controller
  // must see exactly one report wake per grant and no settlement notice.
  await waitUntil(() => {
    const messages = controller.session.snapshotEvents()
      .filter(event => event.type === 'user/message')
      .filter(event => event.data?.source?.kind === 'superagent-orchestrator-report')
    return [firstValue.grantId, secondValue.grantId].every(grantId => (
      messages.some(event => event.data.source.grantId === grantId)
    ))
  }, 'both Host reports to reach the controller')
  await waitUntil(() => !orchestratorModule.orchestratorScopes.has(secondValue.orchestrator),
    'the reused orchestrator scope to be released after the terminal report is handled')
  const controllerUserMessages = controller.session.snapshotEvents()
    .filter(event => event.type === 'user/message')
    .map(event => {
      const content = event.data?.content
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter(block => block?.type === 'text').map(block => block.text).join('')
          : ''
      return { source: event.data?.source, text }
    })
  for (const grantId of [firstValue.grantId, secondValue.grantId]) {
    assert.equal(
      controllerUserMessages.filter(message => message.source?.kind === 'superagent-orchestrator-report'
        && message.source.grantId === grantId).length,
      1,
      `the Host delivered exactly one report for grant ${grantId}`,
    )
  }
  assert.equal(
    controllerUserMessages.filter(message => message.source?.kind === 'subagent-settled').length,
    0,
    'a reused orchestrator no longer adds a DSH subagent-settled notice to the controller transcript',
  )
  assert.equal(
    controllerUserMessages.filter(message => message.text.includes('SUPERAGENT_REPORT')).length,
    2,
    'the controller model context carries one SUPERAGENT_REPORT per grant, not the duplicate settlement notice',
  )
})


test('a reused orchestrator delivers one report wake for every report state', async () => {
  const provider = nextProvider('reused-report-states')
  const states = ['completed', 'need-human', 'waiting', 'failed']
  let reportsEmitted = 0
  registerAdapter(provider, {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      // Every delegate appends to the same fixed Session; the last start card
      // (or the first-activation prompt) names the grant of this run.
      const startCard = startCardOf(options)
      const grantId = startCard?.a?.g
        ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
      assert.ok(grantId, 'the reused orchestrator sees its new grant card')
      if (startCard !== undefined) {
        assert.equal(startCard.k, 'orchestrator-start')
        assert.equal(startCard.v, 1)
        assert.deepEqual(startCard.r, { t: 'superagent_run', a: 'status', w: startCard.a.ws, f: 'demo' })
        assert.ok(startCard.n.includes('superagent_run'), 'the start card names the loop action')
      }
      const state = states[reportsEmitted]
      assert.ok(state, `unexpected extra orchestrator activation ${reportsEmitted}`)
      reportsEmitted += 1
      yield* emitText(`SUPERAGENT_REPORT ${state}\n${state} detail for grant ${grantId}.`)
    },
  })
  // The ticket is already pending, so the first delegate materialises the fixed
  // orchestrator on demand with the caller-delivered spawn path. Every later
  // delegate cold-resumes that same Session with a new grant.
  const { workspace } = await createBoundWorkspaceWithRepos('orch-reused-report-states', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  const controller = await ensureTestController(ctx, host, provider)

  const grants = []
  let orchestratorId
  for (const [index, state] of states.entries()) {
    const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
      action: 'delegate',
      workspace,
      feature: 'demo',
      plan: [runPlan('demo', '01')],
    })
    assert.equal(delegated.isError, false, delegated.text)
    const value = delegated.result.value
    if (index === 0) orchestratorId = value.orchestrator
    else assert.equal(value.orchestrator, orchestratorId, 'the same fixed orchestrator Session is reused')
    grants.push(value.grantId)

    await waitUntil(
      () => hostReportsOf(controller).some(report => report.source.grantId === value.grantId
        && report.source.state === state),
      `the Host ${state} report for reuse run ${index + 1}`,
    )
    await waitUntil(() => ctx.agents.get(orchestratorId) === undefined, `the orchestrator to settle after reuse run ${index + 1}`)
    await waitUntil(async () => (await new grantModule.RunGrantStore().read()).grants[value.grantId]?.status === 'revoked',
      `the never-started grant of reuse run ${index + 1} to be revoked`)
  }
  assert.equal(reportsEmitted, states.length, 'each delegate woke the same orchestrator exactly once')

  const userMessages = controller.session.snapshotEvents()
    .filter(event => event.type === 'user/message')
    .map(event => {
      const content = event.data?.content
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter(block => block?.type === 'text').map(block => block.text).join('')
          : ''
      return { source: event.data?.source, text }
    })
  for (const [index, state] of states.entries()) {
    const grantId = grants[index]
    const reports = userMessages.filter(message => message.source?.kind === 'superagent-orchestrator-report'
      && message.source.grantId === grantId)
    assert.equal(reports.length, 1, `grant ${grantId} (${state}) received exactly one Host report`)
    assert.equal(reports[0].source.state, state)
    assert.equal(reports[0].source.form, 'notice', 'the report row is a Host notification card')
    assert.equal(typeof reports[0].source.summary, 'string')
    const card = JSON.parse(reports[0].text)
    assert.equal(card.v, 1)
    assert.equal(card.k, 'orchestrator-report')
    assert.equal(card.a.st, state)
    assert.equal(card.a.g, grantId)
    assert.match(card.p, new RegExp(`^SUPERAGENT_REPORT ${state}`, 'u'))
    assert.deepEqual(card.r, { t: 'superagent_run', a: 'status', w: card.a.ws, f: 'demo' })
  }
  assert.equal(
    userMessages.filter(message => message.source?.kind === 'subagent-settled').length,
    0,
    'the reused path keeps the DSH settlement notice out of the controller transcript for every state',
  )
  assert.equal(
    userMessages.filter(message => message.text.includes('SUPERAGENT_REPORT')).length,
    states.length,
    'the controller model context carries exactly one report per grant',
  )
})

test('a multi-orchestrator feature adopts its most recent orchestrator as fixed and archives the older orchestrator tree', async (t) => {
  const provider = nextProvider('legacy-orchestrator-migration')
  registerAdapter(provider, {
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* () {
      yield* emitText('legacy orchestrator answered')
    },
  })
  const { workspace, base } = await createBoundWorkspaceWithRepos('legacy-migration', ['repo-a'], provider)
  await writeTestSpec(workspace, 'demo')
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  const controller = await ensureTestController(ctx, host, provider)

  const oldGrantId = 'old-legacy-orchestrator-grant'
  const newGrantId = 'new-legacy-orchestrator-grant'
  const oldOrchestrator = 'legacy-orchestrator-old'
  const newOrchestrator = 'legacy-orchestrator-new'
  const oldWorker = 'legacy-orchestrator-worker-old'
  const newWorker = 'legacy-orchestrator-worker-new'
  const otherFeatureOrchestrator = 'other-feature-orchestrator'

  // The pre-fix delegate spawned one orchestrator per run through the official
  // subagent runtime. Spawn both the same way so the controller catalog holds
  // them exactly as the old one-run-one-orchestrator history did.
  for (const [id, grantId] of [[oldOrchestrator, oldGrantId], [newOrchestrator, newGrantId]]) {
    const activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'Orchestrator · demo',
      name: orchestratorModule.orchestratorSessionName('demo', grantId),
      childId: id,
      parent: controller,
      signal: new AbortController().signal,
      cwd: orchestratorModule.orchestratorWorkingDirectory(workspace, 'demo'),
      prompt: [{ type: 'text', text: 'Superagent Run Orchestrator legacy probe' }],
      delivery: 'caller',
      maxDepth: 2,
    })
    await activation.result
  }

  // The old orchestrators had Worker Sessions below them. Their headers carry
  // the creator link the migration follows (the catalogs alone are not relied
  // upon): worker-old belongs to the old orchestrator, worker-new to the one
  // that must stay the fixed orchestrator.
  const handles = []
  for (const [id, parentSession] of [[oldWorker, oldOrchestrator], [newWorker, newOrchestrator]]) {
    handles.push(await ctx.agents.create({
      sessionId: id,
      meta: { cwd: base, origin: 'subagent', delegationDepth: 2, parentSession },
      agentOptions: { provider, model: 'fake-model' },
    }))
  }
  const unrelated = await newAgent('legacy-orchestrator-unrelated', base, provider)
  handles.push(await ctx.agents.create({
    sessionId: otherFeatureOrchestrator,
    meta: { cwd: base, origin: 'subagent', delegationDepth: 1, parentSession: controller.id },
    agentOptions: { provider, model: 'fake-model' },
  }))
  t.after(async () => {
    for (const handle of handles.reverse()) {
      try {
        await handle.dispose()
      } catch {
        // The Host may already own the Session teardown.
      }
    }
  })

  // Historical grants name the old orchestrators with increasing issue
  // times; the newer grant is the "most recent" one. A second feature's
  // orchestrator is present too, so the per-feature scope can be asserted.
  const grantStore = new grantModule.RunGrantStore()
  const legacyGrant = (id, orchestrator, issuedAt, feature = 'demo') => ({
    id,
    workspace,
    feature,
    authorizedBy: String(controller.id),
    orchestrator,
    issuedAt,
    expiresAt: '2026-12-30T00:00:00.000Z',
    status: 'revoked',
    revokedAt: issuedAt,
    revokedReason: 'run-complete',
  })
  await grantStore.run(async (state) => {
    state.grants[oldGrantId] = legacyGrant(oldGrantId, oldOrchestrator, '2026-12-17T00:00:00.000Z')
    state.grants[newGrantId] = legacyGrant(newGrantId, newOrchestrator, '2026-12-19T00:00:00.000Z')
    state.grants['legacy-grant-other-feature'] = legacyGrant(
      'legacy-grant-other-feature', otherFeatureOrchestrator, '2026-12-20T00:00:00.000Z', 'other-feature',
    )
  })

  const migrationModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-operations.js')).href)
  const archivedBefore = new Set(ctx.workspaceRegistry.archivedSessionIds.map(String))
  for (const id of [oldOrchestrator, newOrchestrator, oldWorker, newWorker, unrelated.id, otherFeatureOrchestrator]) {
    assert.equal(archivedBefore.has(id), false, `${id} starts unarchived`)
  }

  const first = await migrationModule.migrateLegacyFeatureSessions(ctx, { workspace, feature: 'demo' })
  assert.deepEqual(first.adoptedOrchestrators, [{
    workspace,
    feature: 'demo',
    sessionId: newOrchestrator,
    grantId: newGrantId,
  }], 'the most recently used orchestrator is adopted as the fixed one')
  assert.deepEqual([...first.archivedSessionIds].sort(), [oldOrchestrator, oldWorker].sort(),
    'only the older orchestrator and the Worker below it were archived')

  const fixed = await orchestratorModule.readFixedOrchestrator(workspace, 'demo')
  assert.equal(fixed?.sessionId, newOrchestrator, 'the fixed orchestrator is the newest legacy orchestrator')
  assert.equal(fixed?.name, orchestratorModule.orchestratorSessionName('demo', newGrantId),
    'the old subagent name is kept so the reused catalog entry still matches')
  assert.ok(fixed?.spawnedAt, 'the adopted Session is recorded as already materialised, never spawned again')

  const archived = new Set(ctx.workspaceRegistry.archivedSessionIds.map(String))
  assert.equal(archived.has(oldOrchestrator), true, 'the older orchestrator is archived through the Host')
  assert.equal(archived.has(oldWorker), true, 'the old orchestrator Worker is archived through the Host')
  assert.equal(archived.has(newOrchestrator), false, 'the adopted orchestrator stays unarchived')
  assert.equal(archived.has(newWorker), false, 'the adopted orchestrator Worker stays unarchived')
  assert.equal(archived.has(String(unrelated.id)), false, 'an unrelated Session is untouched')
  assert.equal(archived.has(otherFeatureOrchestrator), false, 'another feature orchestrator is untouched')
  assert.equal((await orchestratorModule.readFixedOrchestrator(workspace, 'other-feature')), undefined,
    'another feature fixed record is untouched')
  assert.equal(archived.has(String(controller.id)), false, 'the Portfolio Controller is not a feature Session')

  // The next delegate reuses the adopted Session (no fresh spawn) under a
  // fresh grant, and the name stays the one its catalog entry carries.
  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  assert.equal(delegated.result.value.orchestrator, newOrchestrator)
  assert.equal(delegated.result.value.orchestratorName, fixed.name)
  assert.equal(
    (await orchestratorModule.readFixedOrchestrator(workspace, 'demo'))?.sessionId,
    newOrchestrator,
    'delegate reuses the adopted fixed orchestrator',
  )
  const freshGrant = (await grantStore.read()).grants[delegated.result.value.grantId]
  assert.equal(freshGrant?.orchestrator, newOrchestrator)
  await waitUntil(() => ctx.agents.get(newOrchestrator) === undefined,
    'the reused legacy orchestrator to settle')

  // Re-running the migration archives nothing twice and changes no fixed
  // record; the old orchestrator tree is already in the Host archive set.
  const archivedAfterFirst = [...ctx.workspaceRegistry.archivedSessionIds.map(String)].sort()
  const second = await migrationModule.migrateLegacyFeatureSessions(ctx, { workspace, feature: 'demo' })
  assert.deepEqual(second.adoptedOrchestrators, [], 'the fixed record already exists; nothing is adopted again')
  assert.deepEqual(second.archivedSessionIds, [], 'already-archived Sessions are never sent to archiveSession again')
  assert.deepEqual(second.backfilledFeatures, [], 'the active feature is not an archived-feature backfill')
  assert.deepEqual([...ctx.workspaceRegistry.archivedSessionIds.map(String)].sort(), archivedAfterFirst)
  assert.equal((await orchestratorModule.readFixedOrchestrator(workspace, 'demo'))?.sessionId, newOrchestrator)
})

test('a never-materialised fixed-orchestrator reservation is replaced by the most recent legacy orchestrator', async () => {
  const provider = nextProvider('legacy-orchestrator-placeholder')
  registerAdapter(provider, {
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* () {
      yield* emitText('legacy orchestrator answered')
    },
  })
  const { workspace, base } = await createBoundWorkspaceWithRepos('legacy-placeholder', ['repo-a'], provider)
  const feature = 'placeholder-feature'
  const oldOrchestrator = 'legacy-placeholder-old-orchestrator'
  const newOrchestrator = 'legacy-placeholder-new-orchestrator'
  await newAgent(oldOrchestrator, base, provider)
  await newAgent(newOrchestrator, base, provider)

  // The first finalisation after the fixed-orchestrator change reserved a
  // random id and never spawned it; the legacy history predates that record.
  const reserved = await orchestratorModule.ensureFixedOrchestratorSession({
    workspace,
    feature,
    sessionId: 'legacy-placeholder-reservation',
  })
  assert.equal(reserved.created, true)

  const grantStore = new grantModule.RunGrantStore()
  await grantStore.run(async (state) => {
    state.grants['legacy-placeholder-grant-old'] = {
      id: 'legacy-placeholder-grant-old',
      workspace,
      feature,
      authorizedBy: 'controller-session',
      orchestrator: oldOrchestrator,
      issuedAt: '2026-12-17T00:00:00.000Z',
      expiresAt: '2026-12-30T00:00:00.000Z',
      status: 'revoked',
      revokedAt: '2026-12-17T01:00:00.000Z',
      revokedReason: 'run-complete',
    }
    state.grants['legacy-placeholder-grant-new'] = {
      id: 'legacy-placeholder-grant-new',
      workspace,
      feature,
      authorizedBy: 'controller-session',
      orchestrator: newOrchestrator,
      issuedAt: '2026-12-19T00:00:00.000Z',
      expiresAt: '2026-12-30T00:00:00.000Z',
      status: 'revoked',
      revokedAt: '2026-12-19T01:00:00.000Z',
      revokedReason: 'run-complete',
    }
  })

  const migrationModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-operations.js')).href)
  const report = await migrationModule.migrateLegacyFeatureSessions(ctx, { workspace, feature })
  assert.deepEqual(report.adoptedOrchestrators.map(entry => entry.sessionId), [newOrchestrator])

  const fixed = await orchestratorModule.readFixedOrchestrator(workspace, feature)
  assert.equal(fixed?.sessionId, newOrchestrator, 'the reservation is replaced by the newest legacy orchestrator')
  assert.equal(fixed?.name, orchestratorModule.orchestratorSessionName(feature, 'legacy-placeholder-grant-new'))
  assert.ok(fixed?.spawnedAt, 'the adopted legacy Session is marked as already materialised')
  const archived = new Set(ctx.workspaceRegistry.archivedSessionIds.map(String))
  assert.equal(archived.has(oldOrchestrator), true)
  assert.equal(archived.has(newOrchestrator), false)
  assert.equal(report.archivedSessionIds.includes(oldOrchestrator), true)
  assert.equal(report.archivedSessionIds.includes(newOrchestrator), false)
})

test('a materialised fixed orchestrator is not replaced by a newer legacy grant', async () => {
  const provider = nextProvider('legacy-orchestrator-materialised')
  registerAdapter(provider, {
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* () {
      yield* emitText('legacy orchestrator answered')
    },
  })
  const { workspace, base } = await createBoundWorkspaceWithRepos('legacy-materialised', ['repo-a'], provider)
  const feature = 'materialised-feature'
  const fixedOrchestrator = 'materialised-fixed-orchestrator'
  const legacyOrchestrator = 'materialised-newer-legacy-orchestrator'
  await newAgent(fixedOrchestrator, base, provider)
  await newAgent(legacyOrchestrator, base, provider)

  // The feature was finalised after the fixed-orchestrator change: its fixed
  // Session exists and its record carries spawnedAt.
  const fixedName = orchestratorModule.orchestratorSessionName(feature, 'materialised-fixed-grant')
  const ensured = await orchestratorModule.ensureFixedOrchestratorSession({
    workspace,
    feature,
    sessionId: fixedOrchestrator,
    at: '2026-12-10T00:00:00.000Z',
  })
  assert.equal(ensured.created, true)
  await orchestratorModule.pinFixedOrchestratorName({
    workspace,
    feature,
    sessionId: fixedOrchestrator,
    name: fixedName,
  })
  await orchestratorModule.markFixedOrchestratorSpawned({
    workspace,
    feature,
    sessionId: fixedOrchestrator,
    at: '2026-12-10T00:05:00.000Z',
  })
  const before = await orchestratorModule.readFixedOrchestrator(workspace, feature)
  assert.equal(before?.sessionId, fixedOrchestrator)
  assert.equal(before?.name, fixedName)
  assert.equal(before?.spawnedAt, '2026-12-10T00:05:00.000Z')

  // A later legacy grant names a different, newer orchestrator Session.
  const grantStore = new grantModule.RunGrantStore()
  await grantStore.run(async (state) => {
    state.grants['materialised-later-grant'] = {
      id: 'materialised-later-grant',
      workspace,
      feature,
      authorizedBy: 'controller-session',
      orchestrator: legacyOrchestrator,
      issuedAt: '2026-12-19T00:00:00.000Z',
      expiresAt: '2026-12-30T00:00:00.000Z',
      status: 'revoked',
      revokedAt: '2026-12-19T01:00:00.000Z',
      revokedReason: 'run-complete',
    }
  })

  const migrationModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-operations.js')).href)
  const report = await migrationModule.migrateLegacyFeatureSessions(ctx, { workspace, feature })
  assert.deepEqual(report.adoptedOrchestrators, [],
    'a materialised fixed orchestrator is never adopted away by a later legacy grant')

  const after = await orchestratorModule.readFixedOrchestrator(workspace, feature)
  assert.deepEqual(after, before, 'the fixed record (sessionId, name, createdAt, spawnedAt) stays untouched')
  assert.equal(after?.sessionId, fixedOrchestrator)

  const archived = new Set(ctx.workspaceRegistry.archivedSessionIds.map(String))
  assert.equal(archived.has(fixedOrchestrator), false, 'the materialised fixed orchestrator stays unarchived')
  assert.equal(archived.has(legacyOrchestrator), true, 'the newer legacy orchestrator is an old orchestrator and is archived')
  assert.equal(report.archivedSessionIds.includes(legacyOrchestrator), true)
  assert.equal(report.archivedSessionIds.includes(fixedOrchestrator), false)
})

test('a reused fixed orchestrator follows the controller current model, its Worker inherits it, and identical selections are not rewritten', async () => {
  const provider = nextProvider('model-follow')
  const startedGrants = new Set()
  const reviewedGrants = new Set()
  let activeGrantId = ''
  const workerCalls = []
  const scripted = scriptedWorker()
  const director = {
    worker: async function* (options) {
      workerCalls.push(options)
      yield* scripted(options)
    },
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const startCard = startCardOf(options)
      const grantId = startCard?.a?.g
        ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
      if (grantId !== undefined && !startedGrants.has(grantId)) {
        startedGrants.add(grantId)
        activeGrantId = grantId
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (activeGrantId !== '' && !reviewedGrants.has(activeGrantId)
        && lastToolMessageText(options).includes('waiting-review')) {
        reviewedGrants.add(activeGrantId)
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'pass',
          summary: 'The fixed orchestrator reviewed the completed Task set.',
        })
        return
      }
      yield* emitText(`SUPERAGENT_REPORT completed\nRun completed under grant ${activeGrantId}.`)
    },
  }
  const { orchestratorCalls } = registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-model-follow', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')
  const controller = await ensureTestController(ctx, host, provider)

  // The fixed orchestrator is created on demand while the controller is on
  // its original model. This is the old-model fixed orchestrator from the bug.
  const first = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(first.isError, false, first.text)
  const firstValue = first.result.value
  const orchestratorId = firstValue.orchestrator
  assert.ok(orchestratorId)

  const waitRunCompleted = async (grantId) => {
    await waitUntil(async () => {
      const record = (await new runModule.WorkspaceRunStore().read())
        .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
      return record?.status === 'completed' && record?.grantId === grantId
    }, `the run under grant ${grantId} to complete`)
    await waitUntil(async () => (await new grantModule.RunGrantStore().read()).grants[grantId]?.status === 'revoked',
      `grant ${grantId} to be revoked after the terminal run`)
    await waitUntil(() => ctx.agents.get(orchestratorId) === undefined, 'the fixed orchestrator to settle')
  }
  const modelSelectionEvents = async () => (await ctx.sessionQuery.readSession(orchestratorId)).events
    .filter(event => event.type === 'model/selection')

  await waitRunCompleted(firstValue.grantId)
  assert.ok(orchestratorCalls.length > 0)
  assert.equal(orchestratorCalls[0].model, 'fake-model')
  assert.equal(workerCalls[0].model, 'fake-model')
  const initialSelections = await modelSelectionEvents()
  assert.equal(initialSelections.length, 1, 'creating the fixed orchestrator records its initial model selection once')
  assert.equal(initialSelections[0].data.model, 'fake-model')
  const callsAfterFirstRun = orchestratorCalls.length

  // The controller switches models. The next delegate must carry that choice
  // onto the cold fixed orchestrator before its new grant prompt runs.
  controller.model.select({ provider, model: 'fake-model-next' })
  assert.equal(controller.model.current()?.model, 'fake-model-next')

  await writeTicket(workspace, 'demo', '02-build-second.md')
  const second = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '02')],
  })
  assert.equal(second.isError, false, second.text)
  const secondValue = second.result.value
  assert.equal(secondValue.orchestrator, orchestratorId, 'the same fixed orchestrator is reused')

  const selectionAfterDelegate = await modelSelectionEvents()
  assert.equal(selectionAfterDelegate.length, 2, 'the reused fixed orchestrator records the new model selection once')
  assert.deepEqual(selectionAfterDelegate.at(-1).data, { provider, model: 'fake-model-next' })
  const syncSeq = selectionAfterDelegate.at(-1).seq

  await waitRunCompleted(secondValue.grantId)

  assert.notEqual(orchestratorCalls.length, callsAfterFirstRun)
  assert.equal(
    orchestratorCalls.slice(callsAfterFirstRun).every(call => call.model === 'fake-model-next'
      && call.provider === provider),
    true,
    'every orchestrator request after the controller switch uses the current model',
  )
  const orchestratorHeaders = (await ctx.sessionQuery.readSession(orchestratorId)).events
    .filter(event => event.type === 'request/header' && event.seq > syncSeq)
  assert.ok(orchestratorHeaders.length > 0)
  assert.equal(orchestratorHeaders.at(-1).data.header.config.model, 'fake-model-next',
    'the reused orchestrator request/header carries the controller current model')

  assert.equal(workerCalls.length, 2)
  assert.equal(workerCalls[1].model, 'fake-model-next', 'the Worker inherits the synced orchestrator model')
  const workerHeaders = (await ctx.sessionQuery.readSession(workerCalls[1].sessionId)).events
    .filter(event => event.type === 'request/header')
  assert.ok(workerHeaders.length > 0)
  assert.equal(workerHeaders.at(-1).data.header.config.model, 'fake-model-next',
    'the Worker request/header uses the controller current model inherited through the orchestrator')

  // With no further controller switch, the next delegate restates the same
  // selection: it must not append another model/selection event.
  await writeTicket(workspace, 'demo', '03-build-third.md')
  const third = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '03')],
  })
  assert.equal(third.isError, false, third.text)
  assert.equal((await modelSelectionEvents()).length, 2,
    'an identical selection is not rewritten again on a repeated delegate')
  await waitRunCompleted(third.result.value.grantId)
  assert.equal(workerCalls.length, 3)
  assert.equal(workerCalls[2].model, 'fake-model-next')
})
