import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { callTool } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import {
  deferred,
  emitText,
  emitToolCall,
  runPlan,
  scriptedWorker,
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
  nextProvider,
  orchestratorModule,
  registerAdapter,
  runModule,
  waitUntil,
  writeTicket,
} from './helpers/orchestrator-fixture.mjs'

test('delegate returns immediately with the orchestrator and grant identity; the planning Session keeps chatting while the orchestrator runs the same loop and integrates', async () => {
  const provider = nextProvider('lifecycle')
  // The Worker's gate keeps the run in flight while the planning Session chats.
  const workerGate = deferred()
  const gatedWorker = scriptedWorker({ 'demo/01': { gates: [workerGate.promise] } })
  let orchestratorStep = 0
  let handledWakes = 0
  let reviewRecorded = false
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
        const grantId = /"grantId": "([^"]+)"/u.exec(messageText({ messages: [wakeMessages.at(-1)] }))?.[1]
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (orchestratorStep === 0) {
        orchestratorStep = 1
        const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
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
  assert.equal(value.orchestratorName, orchestratorModule.orchestratorSessionName('demo', value.grantId))
  assert.ok(value.grantId, 'the delegate result names the grant')
  assert.ok(delegateElapsed < 3000, `delegate returns before the run finishes (${delegateElapsed}ms)`)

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

  // The planning Session is free: it can hold another human conversation while the
  // orchestrator's run is still waiting on its gated Worker.
  await chatUser(agent, 'what is the orchestrator doing?')
  assert.ok(mainCalls.length >= 2, 'the planning Session answered while the run was still in flight')
  assert.equal(
    agent.session.snapshotEvents()
      .some(event => event.type === 'assistant/message'
        && JSON.stringify(event.data).includes('main acknowledged')),
    true,
    'the planning Session kept chatting with the human',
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
    'the orchestrator joins the planning Session preset generation',
  )
  assert.equal(orchestratorCalls.length >= 1, true)
  assert.equal(orchestratorCalls[0].provider, provider, 'the orchestrator inherits the planning Session model route')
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
