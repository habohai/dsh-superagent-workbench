/**
 * Real Host acceptance for environment-panel/01: the orchestrator and Worker
 * activations carry role labels, and their spawn names make the hierarchy
 * visible in the catalog path.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { callTool } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import { deferred, runPlan } from './helpers/workspace-run-script.mjs'
import {
  RUN_TOOL,
  createBoundWorkspaceWithRepos,
  ctx,
  host,
  followupUser,
  nextProvider,
  registerAdapter,
  runModule,
  sameActivationRunDirector,
  waitUntil,
  writeTicket,
} from './helpers/orchestrator-fixture.mjs'

test('after a run the subagent catalog distinguishes Orchestrator and Worker labels and shows the name-path hierarchy', async () => {
  const provider = nextProvider('labels')
  const finishGate = deferred()
  registerAdapter(provider, sameActivationRunDirector(finishGate))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('subagent-labels', ['repo-a'], provider)
  await writeTestSpec(workspace, 'demo')
  await writeTicket(workspace, 'demo', '01-build-widget.md')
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

  try {
    // The same recursive catalog the Host's subagent column reads: labels are
    // flat rows, paths come from the spawn names along the parent chain.
    const entries = await ctx.subagents.listDescendants(controller.id)
    const rows = entries.filter(entry => entry.kind === 'child')

    const orchestrator = rows.find(row => row.id === value.orchestrator)
    assert.ok(orchestrator, 'the controller Session catalog lists the orchestrator')
    assert.equal(orchestrator.label, 'Orchestrator · demo')
    assert.match(value.orchestratorName, /^orchestrator-demo-[a-z0-9]{8}$/u)
    assert.equal(orchestrator.name, value.orchestratorName)
    assert.equal(orchestrator.path, value.orchestratorName, 'the orchestrator is the first named path segment')
    assert.equal(orchestrator.depth, 1)

    const workers = rows.filter(row => row.parentId === value.orchestrator)
    assert.equal(workers.length, 1, 'the orchestrator catalog lists its Worker')
    const worker = workers[0]
    assert.equal(worker.label, 'Worker · demo/01')
    assert.match(worker.name, /^worker-demo-01-[a-z0-9]{8}$/u)
    assert.equal(worker.depth, 2)
    assert.equal(worker.parentId, value.orchestrator)
    assert.equal(
      worker.path,
      `${value.orchestratorName}/${worker.name}`,
      'the Worker path starts at the orchestrator and then the worker- prefix',
    )
    assert.notEqual(orchestrator.label, worker.label, 'the flat subagent column can tell the roles apart')
  } finally {
    finishGate.resolve()
  }

  await waitUntil(() => ctx.agents.get(value.orchestrator) === undefined, 'the orchestrator Session to settle')
})
