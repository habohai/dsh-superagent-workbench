/**
 * Test-only fixture for the run-loop conformance tests.
 *
 * Run authorization now belongs to the Portfolio Controller alone. The old
 * workspace-run / run-grant / worker host tests still exercise the Host loop
 * through their bound Domain Lead; this helper provisions the exact
 * durable state a real controller delegation would leave behind (a grant
 * bound to that Session as orchestrator, plus its in-memory OrchestratorScope)
 * so the same loop runs unchanged. The production authorization boundary is
 * covered separately by planning-session-authorization.test.mjs and the
 * controller / portfolio host tests; no production code checks a test flag.
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const libUrl = name => pathToFileURL(join(process.cwd(), 'lib', name)).href
const [{ WorkspaceStore }, { RunGrantStore, issueRunGrant, revokeRunGrant }, { orchestratorScopes }, { IntegrationQueueStore }, { WorkspaceRunStore, workspaceRunStateKey }] = await Promise.all([
  import(libUrl('workspace-store.js')),
  import(libUrl('run-grant.js')),
  import(libUrl('orchestrator.js')),
  import(libUrl('integration-queue.js')),
  import(libUrl('workspace-run.js')),
])

async function featureOfDefault(workspace) {
  const entries = await readdir(join(workspace, '.scratch'), { withFileTypes: true })
  const features = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  if (features.length !== 1) {
    throw new Error(`the test orchestrator grant needs an explicit feature when ${features.length} features exist`)
  }
  return features[0]
}

/**
 * Give a bound Domain Lead the durable state of a controller-delegated
 * orchestrator: an issued grant bound to it plus its OrchestratorScope.
 * @param agent - the bound Domain Lead acting as the test orchestrator.
 * @param feature - feature name, optional only for a single-feature Workspace.
 * @param plan - the delegated Task Packet plan the `start` call will present.
 * @returns the provisioned grant identity.
 */
export async function provisionTestOrchestrator(agent, feature, plan = [], orchestrator = String(agent.id)) {
  const sessionId = String(agent.id)
  const workspaceState = await new WorkspaceStore().read()
  const record = Object.values(workspaceState.workspaces)
    .find(candidate => candidate.planningSessionId === sessionId)
  if (record === undefined) throw new Error(`no Workspace is bound to test orchestrator ${sessionId}`)
  const featureName = feature ?? await featureOfDefault(record.root)
  let grant
  await new RunGrantStore().run(async (state) => {
    const outcome = issueRunGrant(state, {
      workspace: record.root,
      feature: featureName,
      authorizedBy: sessionId,
      orchestrator,
      now: Date.now(),
    })
    if (!outcome.ok) throw new Error(outcome.message)
    grant = outcome.grant
  })
  if (orchestrator === sessionId) {
    orchestratorScopes.register({
      sessionId,
      workspace: record.root,
      feature: featureName,
      grantId: grant.id,
      authorizedBy: sessionId,
      name: `test-orchestrator-${featureName}`.slice(0, 32),
      plan,
      startedAt: new Date().toISOString(),
      started: false,
    })
    // This top-level Session is a test-only stand-in for the subagent-origin
    // orchestrator. Its role now takes precedence over the Domain Lead tool
    // mask, which the visibility policy recomputes on `tools/change`.
    agent.ctx.emit('tools/change')
  }
  return { grantId: grant.id, workspace: record.root, feature: featureName, grant }
}

/**
 * Update the delegated plan of a provisioned test orchestrator before `start`.
 * @param agent - the Session whose OrchestratorScope to update.
 * @param plan - the plan the next `superagent_run start` will present.
 */
export function setTestOrchestratorPlan(agent, plan) {
  const scope = orchestratorScopes.get(String(agent.id))
  if (scope !== undefined) scope.plan = plan ?? []
}

/**
 * Match the delegated feature to an explicit `start` argument (or to the
 * single-feature auto-resolution when the argument is omitted).
 * @param agent - the Session whose OrchestratorScope to update.
 * @param feature - the explicit feature argument, or undefined.
 */
export function setTestOrchestratorFeature(agent, feature) {
  const scope = orchestratorScopes.get(String(agent.id))
  if (scope !== undefined) scope.feature = feature ?? ''
}

/**
 * Provision a test orchestrator scope without a grant for the worker-dispatch
 * conformance tests; their `superagent_worker` calls need the orchestrator
 * role (a Domain Lead is refused), and each call sets its matching plan.
 * @param agent - the bound Session that will act as the orchestrator.
 */
export async function enableTestOrchestratorRole(agent) {
  const sessionId = String(agent.id)
  const existing = orchestratorScopes.get(sessionId)
  if (existing !== undefined) {
    existing.plan = []
    if (existing.workspace !== '') return
  }
  const workspaceState = await new WorkspaceStore().read()
  const record = Object.values(workspaceState.workspaces)
    .find(candidate => candidate.planningSessionId === sessionId)
  if (record === undefined) throw new Error(`no Workspace is bound to test orchestrator ${sessionId}`)
  orchestratorScopes.register({
    sessionId,
    workspace: record.root,
    feature: 'test',
    grantId: existing?.grantId ?? 'test-only',
    authorizedBy: sessionId,
    name: `test-orchestrator`.slice(0, 32),
    plan: [],
    startedAt: new Date().toISOString(),
    started: true,
  })
  agent.ctx.emit('tools/change')
}

/**
 * Wrap one `superagent_worker` call so its Task Packet matches the test
 * orchestrator's delegated plan.
 * @param agent - the calling Session.
 * @param args - the Task Packet tool arguments.
 */
export function setTestWorkerPlan(agent, args) {
  const scope = orchestratorScopes.get(String(agent.id))
  if (scope !== undefined) scope.plan = [args]
}

/**
 * Wait until the integration queue requests of one suspended test-orchestrator
 * run reach a terminal state.
 * @param ids - queue request ids from the suspended result.
 */
export async function waitForTestIntegrationRequests(ids) {
  const store = new IntegrationQueueStore()
  const pending = new Set(ids)
  const deadline = Date.now() + 20000
  while (pending.size > 0) {
    const state = await store.read()
    for (const id of [...pending]) {
      const request = Object.values(state.workspaces)
        .flatMap(workspace => workspace.requests)
        .find(candidate => candidate.id === id)
      if (request !== undefined && ['done', 'blocked', 'failed'].includes(request.status)) pending.delete(id)
    }
    if (pending.size === 0) break
    if (Date.now() > deadline) throw new Error(`timed out waiting for test integration requests: ${[...pending].join(', ')}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

let testAutoReviewPass = true

/** Let a final-review test record the overall review itself. */
export function setTestAutoReviewPass(value) { testAutoReviewPass = value }

async function rawToolCall(ctx, agent, name, args) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: `call-${Math.random().toString(36).slice(2)}`,
      name,
      arguments: JSON.stringify(args),
    }],
    signal: new AbortController().signal,
    agent,
  })
  const result = batch.results[0].result
  return {
    result,
    text: result.content.map(block => block.text ?? '').join(''),
    isError: result.isError,
  }
}

/**
 * Drive `superagent_run start` for a bound test agent through a provisioned
 * orchestrator identity, resuming integration suspensions and recording the
 * pass overall review the orchestrator-owned run is hard-gated on.
 * @param ctx - real Host context.
 * @param agent - the bound Session acting as the test orchestrator.
 * @param args - the start tool arguments.
 * @returns the terminal tool result.
 */
export async function invokeTestRunStart(ctx, agent, args) {
  setTestOrchestratorPlan(agent, args.plan ?? [])
  setTestOrchestratorFeature(agent, args.feature)
  let result = await rawToolCall(ctx, agent, 'superagent_run', args)
  let guard = 0
  while (!result.isError && result.result.value?.status === 'waiting-integration' && guard < 50) {
    guard += 1
    await waitForTestIntegrationRequests(result.result.value.pendingIntegrationIds ?? [])
    result = await rawToolCall(ctx, agent, 'superagent_run', args)
  }
  if (testAutoReviewPass && !result.isError && result.result.value?.status === 'waiting-review') {
    const review = await rawToolCall(ctx, agent, 'superagent_review', {
      action: 'record',
      feature: result.result.value.feature,
      reviewer: 'test-orchestrator',
      verdict: 'pass',
      summary: 'The test orchestrator reviewed the completed Task set against the spec.',
    })
    if (!review.isError) {
      result = {
        ...result,
        result: { ...result.result, value: { ...result.result.value, status: 'completed' } },
      }
    } else if (/has no Task tickets/u.test(review.text)) {
      // A zero-Task run has nothing to review; the old direct path completed
      // it directly. Emulate that terminal finalize for the grant-only
      // fixtures: revoke the grant and mark the run record completed.
      const now = new Date().toISOString()
      await new RunGrantStore().run(async (state) => {
        if (state.grants[args.grantId]?.status === 'started') {
          revokeRunGrant(state, args.grantId, { at: now, reason: 'completed' })
        }
      })
      await new WorkspaceRunStore().run(async (state) => {
        for (const record of Object.values(state.runs)) {
          if (record.grantId === args.grantId && record.status !== 'completed') {
            record.status = 'completed'
            record.updatedAt = now
            record.stoppedAt = now
          }
        }
      })
      result = {
        ...result,
        result: { ...result.result, value: { ...result.result.value, status: 'completed' } },
      }
    }
  }
  return result
}

/** Whether an Agent is a normal (non-subagent) Session bound to a Workspace. */
export async function isBoundPlanningAgent(agent) {
  if (agent === undefined || agent.session?.header?.origin === 'subagent') return false
  const workspaceState = await new WorkspaceStore().read()
  return Object.values(workspaceState.workspaces)
    .some(candidate => candidate.planningSessionId === String(agent.id))
}
