import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { callTool } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import {
  latestNotificationGrantId,
deferred,
  emitText,
  emitToolCall,
  runPlan,
  scriptedWorker,
} from './helpers/workspace-run-script.mjs'
import {
  RUN_TOOL,
  TASK_TOOL,
  createBoundWorkspaceWithRepos,
  ctx,
  host,
  followupUser,
  grantModule,
  messageText,
  nextProvider,
  orchestratorModule,
  registerAdapter,
  runModule,
  sameActivationRunDirector,
  waitUntil,
  writeTicket,
} from './helpers/orchestrator-fixture.mjs'

const acceptedDoneTicket = `# 01: Build save button

**What to build:** Build the save button.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** done
**Worker:** none
**Reports:** 1:done

## Executions

<!-- Execution reports append below this line. -->
`

test('an orchestrator model error becomes a need-you row asking to re-authorize or retry', async () => {
  const provider = nextProvider('model-error')
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* () {
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: 'scripted model failure', code: 'SCRIPTED_FAILURE' } },
      }
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-model-error', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  const ticketBefore = await readFile(ticketPath, 'utf8')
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
    const rows = await orchestratorModule.readOrchestratorFailures(workspace)
    return rows.some(row => row.feature === 'demo' && row.kind === 'model-error')
  }, 'the orchestrator model-error failure record')

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const row = needYou.result.value.tasks.find(task => task.id === 'orchestrator-failure:demo')
  assert.ok(row, 'need-you carries the derived orchestrator-failure row')
  assert.equal(row.stage, 'person')
  assert.equal(row.waitsFor, 'blocked')
  assert.match(row.title, /Orchestrator failed/i)
  assert.match(row.title, /Re-authorize or retry/i)
  assert.match(needYou.text, /orchestrator-failure:demo/)
  assert.match(needYou.text, /Re-authorize or retry/i)

  // No run started, so no ticket was moved and no Worker was dispatched.
  const ticket = await readFile(ticketPath, 'utf8')
  assert.equal(ticket, ticketBefore)
  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record, undefined, 'a failed orchestrator never starts a run')
  await waitUntil(async () => {
    const grant = (await new grantModule.RunGrantStore().read()).grants[value.grantId]
    return grant?.status === 'revoked'
  }, 'the unused orchestrator grant to be revoked after the model error')
  const grant = (await new grantModule.RunGrantStore().read()).grants[value.grantId]
  assert.equal(grant?.revokedReason, 'orchestrator-failed')

  // Because the unused grant was revoked, the human can re-authorize with a
  // fresh explicit invocation and the Domain Lead can delegate again.
  await followupUser(agent, 'run this feature')
  const again = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(again.isError, false, again.text)
  assert.ok(again.result.value.grantId)
  assert.notEqual(again.result.value.grantId, value.grantId, 're-authorization issues a fresh grant')
})

test('a failed orchestrator Workspace check refuses the start and never begins the run', async () => {
  const provider = nextProvider('workspace-check')
  let orchestratorStep = 0
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      if (orchestratorStep === 0) {
        orchestratorStep = 1
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      yield* emitText('orchestrator saw the refusal')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-workspace-check', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  const ticketBefore = await readFile(ticketPath, 'utf8')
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

  // Corrupt the grant's Workspace root after delegation: the orchestrator's
  // check must fail and must not fall back to any other binding.
  const grantStore = new grantModule.RunGrantStore()
  await grantStore.run(async (state) => {
    state.grants[value.grantId].workspace = join(workspace, 'not-a-workspace')
  })

  await waitUntil(async () => {
    const rows = await orchestratorModule.readOrchestratorFailures(workspace)
    return rows.some(row => row.feature === 'demo' && row.kind === 'run-start-failed')
  }, 'the orchestrator Workspace-check failure row')
  const rows = await orchestratorModule.readOrchestratorFailures(workspace)
  const failure = rows.find(row => row.feature === 'demo')
  assert.match(failure?.message ?? '', /Workspace/i)
  assert.match(failure?.message ?? '', /not started/i)

  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record, undefined, 'a failed Workspace check never starts the run')
  const ticket = await readFile(ticketPath, 'utf8')
  assert.equal(ticket, ticketBefore)

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.ok(
    needYou.result.value.tasks.some(task => task.id === 'orchestrator-failure:demo'),
    'the failed Workspace check surfaces as the orchestrator-failure need-you row',
  )
})

test('a successful run start and a successful run completion clear the feature orchestrator-failure record', async () => {
  const provider = nextProvider('failure-clear')
  const finishGate = deferred()
  const workerGate = deferred()
  const director = sameActivationRunDirector(finishGate)
  director.worker = scriptedWorker({ 'demo/01': { gates: [workerGate.promise] } })
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-failure-clear', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')

  const recordStaleFailure = async (message) => {
    await orchestratorModule.recordOrchestratorFailure({
      workspace,
      feature: 'demo',
      kind: 'run-start-failed',
      message,
      grantId: 'earlier-grant',
      orchestrator: 'earlier-orchestrator',
      at: new Date().toISOString(),
    })
  }
  await recordStaleFailure('An earlier attempt never started.')
  assert.equal((await orchestratorModule.readOrchestratorFailures(workspace)).length, 1)

  const controller = await ensureTestController(ctx, host, provider)
const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
  action: 'delegate',
  workspace,
  feature: 'demo',
  plan: [runPlan('demo', '01')],
})
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value

  // The Worker is gated, so the run is genuinely in flight when the start
  // succeeds: that successful start has already cleared the old row.
  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'running'
  }, 'the delegated run to start')
  // The clear runs just after the start persists the run record; observe its
  // effect instead of racing that write.
  await waitUntil(async () => (await orchestratorModule.readOrchestratorFailures(workspace)).length === 0,
    'the successful start to clear the old orchestrator-failure record')

  // A row written while the run is in flight is still gone once the run
  // completes (a resumed start and the completion both clear it).
  await recordStaleFailure('Written while the run was in flight.')
  workerGate.resolve()
  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed'
  }, 'the delegated run to complete')
  assert.deepEqual(
    await orchestratorModule.readOrchestratorFailures(workspace),
    [],
    'a successful run completion leaves no orchestrator-failure record',
  )
  finishGate.resolve()
  await waitUntil(() => ctx.agents.get(value.orchestrator) === undefined, 'the orchestrator session to settle')
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.deepEqual(
    await orchestratorModule.readOrchestratorFailures(workspace),
    [],
    'the terminal check does not re-add a failure after completion',
  )
})

test('need_you hides and clears an orchestrator failure for a fully done feature but keeps a live one', async () => {
  const provider = nextProvider('done-feature-failure')
  registerAdapter(provider, {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* () {
      yield* emitText('orchestrator idle')
    },
  })
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-done-failure', ['repo-a'], provider)
  await writeTicket(workspace, 'done-feature', '01-done.md', acceptedDoneTicket)
  await writeTicket(workspace, 'open-feature', '01-waiting.md')
  const at = new Date().toISOString()
  await orchestratorModule.recordOrchestratorFailure({
    workspace,
    feature: 'done-feature',
    kind: 'run-start-failed',
    message: 'The old false alarm for an already accepted feature.',
    grantId: 'old-grant',
    orchestrator: 'old-orchestrator',
    at,
  })
  await orchestratorModule.recordOrchestratorFailure({
    workspace,
    feature: 'open-feature',
    kind: 'run-start-failed',
    message: 'The orchestrator of a feature that is not done yet.',
    grantId: 'live-grant',
    orchestrator: 'live-orchestrator',
    at,
  })

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const ids = needYou.result.value.tasks.map(task => task.id)
  assert.equal(
    ids.includes('orchestrator-failure:done-feature'),
    false,
    'a fully done feature does not show an orchestrator-failure row',
  )
  assert.equal(
    ids.includes('orchestrator-failure:open-feature'),
    true,
    'a feature that is not done keeps its orchestrator-failure row',
  )

  const rows = await orchestratorModule.readOrchestratorFailures(workspace)
  assert.deepEqual(
    rows.map(row => row.feature).sort(),
    ['open-feature'],
    'the already-done feature stale row is cleared through the normal code path',
  )
  const again = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(again.isError, false, again.text)
  assert.equal(
    again.result.value.tasks.some(task => task.id === 'orchestrator-failure:done-feature'),
    false,
    'the stale row stays hidden after it was cleared',
  )
})
