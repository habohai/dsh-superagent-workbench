import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { callTool } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import { deferred, runPlan } from './helpers/workspace-run-script.mjs'
import {
  RUN_TOOL,
  TASK_TOOL,
  createBoundWorkspaceWithRepos,
  ctx,
  host,
  followupUser,
  nextProvider,
  orchestratorModule,
  registerAdapter,
  runModule,
  sameActivationRunDirector,
  waitUntil,
  writeTicket,
} from './helpers/orchestrator-fixture.mjs'

test('a completed delegated run is not recorded as run-start-failed after its orchestrator scope is released', async () => {
  const provider = nextProvider('completed-scope-race')
  const finishGate = deferred()
  registerAdapter(provider, sameActivationRunDirector(finishGate))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-scope-race', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')
  const controller = await ensureTestController(ctx, host, provider)

  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed'
  }, 'the delegated run to complete')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* done$/m)

  // What the `agent/disposed` handler does for an already terminal run: the
  // in-memory scope is dropped before `activation.result` settles. That must
  // not turn a normally finished orchestrator into a run-start-failed alarm.
  orchestratorModule.orchestratorScopes.release(value.orchestrator)
  finishGate.resolve()
  await waitUntil(() => ctx.agents.get(value.orchestrator) === undefined, 'the orchestrator session to settle')
  await new Promise(resolve => setTimeout(resolve, 1000))

  assert.deepEqual(
    await orchestratorModule.readOrchestratorFailures(workspace),
    [],
    'a completed run leaves no orchestrator-failure record',
  )
  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.equal(
    needYou.result.value.tasks.some(task => String(task.id).startsWith('orchestrator-failure:')),
    false,
    'a completed run leaves no orchestrator-failure need-you row',
  )
})
