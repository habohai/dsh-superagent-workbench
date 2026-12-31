import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, snapshotDirectory } from './helpers/workspace-fixture.mjs'

const STATUS_TOOL = 'superagent_status'
const WORKSPACE_TOOL = 'superagent_workspace'
const STATE_DIR = 'dsh-superagent-workbench'
const WEBSERVER_PATCH = `- insert:
    - id: webserver
      name: '@deepseek-ai/dsh-host-webserver'
      config:
        host: 127.0.0.1
        port: 0
`

let host
let ctx
let pluginModule
let adapterDispose
const handles = []

before(async () => {
  host = await openRealHost({ extraPatch: WEBSERVER_PATCH })
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  // create binds a fresh Domain Lead whose queued handover prompt runs the
  // profile's fake model.
  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  class ScriptedAdapter extends LlmAdapter {
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'acknowledged' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'acknowledged' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  adapterDispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
  await waitForRoute()
})

after(async () => {
  adapterDispose?.()
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

/** Create a Workspace and return the Domain Lead the Host bound for it. */
async function createBoundLead(base, label, root, title) {
  const initiator = await newAgent(label, base)
  const created = await callTool(ctx, initiator, WORKSPACE_TOOL, { action: 'create', path: root, title })
  assert.equal(created.isError, false, created.text)
  const planningSessionId = created.result.value.workspace.planningSessionId
  assert.ok(planningSessionId)
  assert.notEqual(planningSessionId, label)
  const agent = ctx.agents.get(planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  return agent
}

async function newAgent(sessionId, cwd) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

function readUrl(query, path = pluginModule.WORKSPACE_PANEL_READ_PATH) {
  const url = new URL(`http://webserver${path}`)
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, value)
  }
  return url.toString()
}

async function readRoute(query, options = {}) {
  const response = await ctx.webServer.readResource(
    new Request(readUrl(query, options.path ?? pluginModule.WORKSPACE_PANEL_READ_PATH), {
      method: options.method ?? 'GET',
    }),
    ctx.connection.browserPeer,
  )
  const text = await response.text()
  let value
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  return { response, status: response.status, text, value }
}

async function waitForRoute() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await readRoute({ sessionId: 'route-ready-probe', action: 'overview' })
    if (result.response.headers.get('content-type')?.includes('application/json') === true) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('the Superagent Workbench read route was not registered')
}

function stateTicket(number, title, execution, blockedBy = 'None (can start immediately)') {
  return `# ${number}: ${title}

**What to build:** Exercise the read-only feature-state projection.

**Blocked by:** ${blockedBy}

**Status:** ready-for-agent

**Execution:** ${execution}
**Worker:** none
**Reports:** none
`
}

async function writeFeature(root, feature, tickets) {
  const directory = join(root, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
  for (const ticket of tickets) {
    await writeFile(
      join(directory, `${ticket.number}-task.md`),
      stateTicket(ticket.number, ticket.title, ticket.execution, ticket.blockedBy),
      'utf8',
    )
  }
}

async function snapshotOrEmpty(directory) {
  try {
    return await snapshotDirectory(directory)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return {}
    throw error
  }
}

test('superagent_status and the read route state action return the same projection for one Workspace', async () => {
  const base = await freshDir('feature-state-route')
  const root = join(base, 'feat-state')
  const agent = await createBoundLead(base, 'feature-state-agent', root, 'Feature State Workspace')
  const canonical = await realpath(root)

  // Three different projections: a ready feature that also carries flags, a
  // spec-only empty feature, and an all-done feature with no current review.
  await writeFeature(root, 'demo', [
    { number: '01', title: 'Ready task', execution: 'pending' },
    { number: '02', title: 'Blocked task', execution: 'blocked' },
  ])
  // Give demo an over-budget spec: the size flag is reported, while the
  // feature must stay exactly as runnable as the same tickets under budget.
  await writeFile(
    join(root, '.scratch', 'demo', 'spec.md'),
    `${Array.from({ length: 220 }, (_, index) => `- spec line ${index + 1}`).join('\n')}\n`,
    'utf8',
  )
  await mkdir(join(root, '.scratch', 'empty-feature'), { recursive: true })
  await writeFile(join(root, '.scratch', 'empty-feature', 'spec.md'), '# empty-feature\n', 'utf8')
  await writeFeature(root, 'unreviewed-feature', [
    { number: '01', title: 'Done task', execution: 'done' },
  ])

  const dataDirectory = join(host.home, 'data', STATE_DIR)
  const workspaceBefore = await snapshotDirectory(root)
  const dataBefore = await snapshotOrEmpty(dataDirectory)

  const viaTool = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(viaTool.isError, false, viaTool.text)
  const projected = viaTool.result.value
  assert.deepEqual(
    Object.keys(projected).sort(),
    ['features', 'hygiene', 'retro', 'sessions', 'verify', 'workspace'],
  )
  assert.equal('archived' in projected, false, 'the status tool Workspace output has no archived section')
  assert.deepEqual(projected.retro, { lastRetroAt: null, doneSince: 0 },
    'the status read carries the retro read model; no feature is done in this fixture')
  // The fixture has no .scratch/verify-config.json and the default profile
  // verify.repos is empty: the state says so and carries the DL reminder.
  assert.equal(projected.verify?.status, 'unconfigured')
  assert.equal(projected.verify?.unconfigured, true)
  assert.match(projected.verify?.reminder ?? '', /Domain Lead/)
  assert.deepEqual(
    projected.hygiene,
    { count: 1 },
    'the status read carries the hygiene count of the over-budget demo spec',
  )
  assert.equal(projected.workspace, canonical)
  assert.deepEqual(
    projected.features.map(feature => feature.feature),
    ['demo', 'empty-feature', 'unreviewed-feature'],
  )
  assert.deepEqual(projected.features.map(feature => feature.stage), ['ready', 'empty', 'unreviewed'])
  const projectionFields = feature => ({
    feature: feature.feature,
    hasSpec: feature.hasSpec,
    stage: feature.stage,
    flags: feature.flags,
    counts: feature.counts,
  })
  assert.deepEqual(projectionFields(projected.features[0]), {
    feature: 'demo',
    hasSpec: true,
    stage: 'ready',
    flags: ['blocked', 'awaiting-human'],
    counts: { total: 2, done: 0, blocked: 1, ready: 1 },
  })
  assert.equal(projected.features[0].specBudget.lines, 220)
  assert.equal(projected.features[0].specBudget.lineExcess, 20)
  assert.equal(projected.features[0].specBudget.overBudget, true)
  assert.equal(
    projected.features[0].stage,
    'ready',
    'an over-budget spec never blocks scheduling',
  )
  assert.deepEqual(projectionFields(projected.features[1]), {
    feature: 'empty-feature',
    hasSpec: true,
    stage: 'empty',
    flags: [],
    counts: { total: 0, done: 0, blocked: 0, ready: 0 },
  })
  assert.deepEqual(projectionFields(projected.features[2]), {
    feature: 'unreviewed-feature',
    hasSpec: true,
    stage: 'unreviewed',
    flags: [],
    counts: { total: 1, done: 1, blocked: 0, ready: 0 },
  })
  // Every projection also carries the one shared schedulability verdict.
  assert.deepEqual(
    projected.features.map(feature => feature.schedulability.reason),
    ['runnable', 'no-tickets', 'no-ready-ticket'],
  )
  assert.deepEqual(Object.keys(projected.sessions).sort(), [
    'controller',
    'orchestrators',
    'planning',
    'workers',
  ])
  assert.deepEqual(projected.sessions.orchestrators, [])
  assert.deepEqual(projected.sessions.workers, [])

  const route = await readRoute({ sessionId: agent.id, action: 'state' })
  assert.equal(route.status, 200, route.text)
  assert.deepEqual(
    route.value,
    { ...projected, archived: [] },
    'the state route returns the shared Workspace projection: the tool values plus the internal name-only archived reference list',
  )

  // The tool also answers one feature's projection, exactly the entry the
  // Workspace projection already carries for that feature.
  const oneFeature = await callTool(ctx, agent, STATUS_TOOL, { feature: 'demo' })
  assert.equal(oneFeature.isError, false, oneFeature.text)
  assert.deepEqual(oneFeature.result.value, projected.features[0])
  assert.deepEqual(
    Object.keys(oneFeature.result.value).sort(),
    ['counts', 'feature', 'flags', 'hasSpec', 'schedulability', 'specBudget', 'stage', 'tasks'],
  )

  // Explicitly naming the same bound Workspace returns the same values.
  const explicit = await callTool(ctx, agent, STATUS_TOOL, { workspace: canonical })
  assert.equal(explicit.isError, false, explicit.text)
  assert.deepEqual(explicit.result.value, projected)

  // Repeated calls are stable and the read changes nothing.
  const viaToolAgain = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.deepEqual(viaToolAgain.result.value, projected, 'the tool read is stable across calls')
  const routeAgain = await readRoute({ sessionId: agent.id, action: 'state' })
  assert.deepEqual(routeAgain.value, route.value, 'the state route is stable across calls')

  assert.deepEqual(
    await snapshotDirectory(root),
    workspaceBefore,
    'no ticket, spec or .scratch file changed bytes and no file was added',
  )
  assert.deepEqual(
    await snapshotOrEmpty(dataDirectory),
    dataBefore,
    'no run, grant, review, repair-request or Session state file changed',
  )
  const events = await agent.session.readEvents()
  assert.equal(
    events.filter(event => event.type === 'command/run').length,
    0,
    'the read-only entries log no panel command',
  )
})

test('the state read keeps the shared read-route admission and reports readable errors', async () => {
  const base = await freshDir('feature-state-validation')
  const root = join(base, 'feat-state-validation')
  const agent = await createBoundLead(
    base,
    'feature-state-validation-agent',
    root,
    'Feature State Validation Workspace',
  )
  await writeFeature(root, 'demo', [
    { number: '01', title: 'Ready task', execution: 'pending' },
  ])

  // Same sessionId / query admission as overview and need-you.
  const missingSession = await readRoute({ action: 'state' })
  assert.equal(missingSession.status, 400)
  assert.equal(missingSession.value.error.code, 'invalid-request')

  const missingAgent = 'feature-state-missing-agent'
  const notLive = await readRoute({ sessionId: missingAgent, action: 'state' })
  assert.equal(notLive.status, 404)
  assert.equal(notLive.value.error.code, 'session-not-live')
  assert.equal(ctx.agents.get(missingAgent), undefined, 'the state read never creates an Agent')

  const withPath = await readRoute({ sessionId: agent.id, action: 'state', path: root })
  assert.equal(withPath.status, 400)
  assert.equal(withPath.value.error.code, 'invalid-request')
  assert.match(withPath.value.error.message, /state read accepts no path/)

  const unknownField = await readRoute({
    sessionId: agent.id,
    action: 'state',
    feature: 'demo',
  })
  assert.equal(unknownField.status, 400)
  assert.match(unknownField.value.error.message, /state read accepts no workspace, feature, chatId, or threadId/)

  // The state read uses the same bound-Workspace admission as need-you: a
  // Session whose working directory is not a Superagent Workspace is refused.
  const unbound = await newAgent('feature-state-unbound-agent', base)
  const unboundRoute = await readRoute({ sessionId: unbound.id, action: 'state' })
  assert.equal(unboundRoute.status, 404)
  assert.equal(unboundRoute.value.error.code, 'workspace-not-found')
  assert.match(unboundRoute.value.error.message, /not a Superagent Workspace/)

  // The tool gives readable validation errors for an unknown feature and an
  // unknown Workspace too (the unit tests cover the same paths in isolation).
  const unknownFeature = await callTool(ctx, agent, STATUS_TOOL, { feature: 'missing' })
  assert.equal(unknownFeature.isError, true)
  assert.match(unknownFeature.text, /Unknown feature "missing"/)
  assert.match(unknownFeature.text, /Workspace/)

  const unknownWorkspace = await callTool(ctx, agent, STATUS_TOOL, {
    workspace: join(base, 'never-a-workspace'),
  })
  assert.equal(unknownWorkspace.isError, true)
  assert.match(unknownWorkspace.text, /does not exist|not a Superagent Workspace/i)
})


test('a same-Workspace Depends on makes the dependent waiting until the provider finishes', async () => {
  const base = await freshDir('feature-state-dependency')
  const root = join(base, 'feat-dependency')
  const agent = await createBoundLead(
    base,
    'feature-state-dependency-agent',
    root,
    'Feature Dependency Workspace',
  )
  const canonical = await realpath(root)
  await writeFeature(root, 'provider', [
    { number: '01', title: 'Provider task', execution: 'pending' },
  ])
  await writeFeature(root, 'dependent', [
    { number: '01', title: 'Dependent task', execution: 'pending' },
  ])
  await writeFile(
    join(root, '.scratch', 'dependent', 'spec.md'),
    '# dependent\n\n**Depends on:** provider\n',
    'utf8',
  )

  // An unfinished provider keeps the dependent waiting with the provider name
  // and its progress; the provider itself is still runnable.
  const waiting = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(waiting.isError, false, waiting.text)
  const waitingDependent = waiting.result.value.features.find(feature => feature.feature === 'dependent')
  assert.equal(waitingDependent.stage, 'waiting')
  assert.equal(waitingDependent.schedulability.reason, 'dependency-waiting')
  assert.deepEqual(waitingDependent.schedulability.dependency.providers, [
    { feature: 'provider', done: 0, total: 1 },
  ])
  const waitingProvider = waiting.result.value.features.find(feature => feature.feature === 'provider')
  assert.equal(waitingProvider.schedulability.reason, 'runnable')
  const route = await readRoute({ sessionId: agent.id, action: 'state' })
  assert.equal(route.status, 200, route.text)
  assert.deepEqual(route.value, { ...waiting.result.value, archived: [] },
    'the route carries the same dependency verdict in the shared Workspace projection')

  // Finish the provider: its only ticket is done and a current pass review
  // covers it. The next projection reads the same files again, no cache.
  await writeFeature(root, 'provider', [
    { number: '01', title: 'Provider task', execution: 'done' },
  ])

  // A controller-owned run can finish `completed` without an overall review
  // pass (the review gate only applies to delegated orchestrator runs). The
  // completed record alone must leave the dependent waiting.
  const runsPath = join(host.home, 'data', STATE_DIR, 'runs.json')
  await mkdir(dirname(runsPath), { recursive: true })
  let runs = { version: 1, sessions: {}, runs: {}, leases: {} }
  try {
    runs = JSON.parse(await readFile(runsPath, 'utf8'))
  } catch (error) {
    if (!(error && typeof error === 'object' && error.code === 'ENOENT')) throw error
  }
  runs.runs[`${canonical}\u0000provider`] = {
    workspace: canonical,
    feature: 'provider',
    planningSessionId: 'main-controller',
    owner: 'main-controller',
    status: 'completed',
    startedAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    maxConcurrent: 1,
    tasks: {},
  }
  await writeFile(runsPath, `${JSON.stringify(runs)}\n`, 'utf8')
  const completedOnly = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(completedOnly.isError, false, completedOnly.text)
  const completedDependent = completedOnly.result.value.features.find(feature => feature.feature === 'dependent')
  assert.equal(completedDependent.stage, 'waiting')
  assert.equal(completedDependent.schedulability.reason, 'dependency-waiting')
  assert.equal(completedDependent.schedulability.dependency.state, 'waiting')
  assert.deepEqual(completedDependent.schedulability.dependency.providers, [
    { feature: 'provider', done: 1, total: 1 },
  ])

  const reviewsPath = join(host.home, 'data', STATE_DIR, 'reviews.json')
  await mkdir(dirname(reviewsPath), { recursive: true })
  let reviews = { version: 1, reviews: {} }
  try {
    reviews = JSON.parse(await readFile(reviewsPath, 'utf8'))
  } catch (error) {
    if (!(error && typeof error === 'object' && error.code === 'ENOENT')) throw error
  }
  reviews.reviews[`${canonical}\u0000provider`] = {
    workspace: canonical,
    feature: 'provider',
    reviewer: 'main-controller',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: 'Looks good.',
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: ['provider/01'],
    cycle: 1,
    recordedAt: '2026-12-18T00:00:00.000Z',
    file: '.scratch/provider/reviews/main-controller.md',
    referenceTaskId: 'provider/01',
    requestFingerprint: 'fp',
  }
  await writeFile(reviewsPath, `${JSON.stringify(reviews)}\n`, 'utf8')

  const satisfied = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(satisfied.isError, false, satisfied.text)
  const satisfiedDependent = satisfied.result.value.features.find(feature => feature.feature === 'dependent')
  assert.equal(satisfiedDependent.stage, 'ready')
  assert.equal(satisfiedDependent.schedulability.reason, 'runnable')
  assert.equal(satisfiedDependent.schedulability.dependency.state, 'satisfied')

  // A feature-level cycle surfaces its full path and is unschedulable, and the
  // read still writes nothing.
  await writeFeature(root, 'cycle-a', [{ number: '01', title: 'A task', execution: 'pending' }])
  await writeFeature(root, 'cycle-b', [{ number: '01', title: 'B task', execution: 'pending' }])
  await writeFile(join(root, '.scratch', 'cycle-a', 'spec.md'), '# cycle-a\n\n**Depends on:** cycle-b\n', 'utf8')
  await writeFile(join(root, '.scratch', 'cycle-b', 'spec.md'), '# cycle-b\n\n**Depends on:** cycle-a\n', 'utf8')
  const beforeCycle = await snapshotDirectory(root)
  const cycled = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(cycled.isError, false, cycled.text)
  const cycleA = cycled.result.value.features.find(feature => feature.feature === 'cycle-a')
  assert.equal(cycleA.stage, 'waiting')
  assert.equal(cycleA.schedulability.schedulable, false)
  assert.equal(cycleA.schedulability.reason, 'dependency-cycle')
  assert.deepEqual(cycleA.schedulability.dependency.path, ['cycle-a', 'cycle-b', 'cycle-a'])
  assert.deepEqual(await snapshotDirectory(root), beforeCycle, 'the dependency read writes no file')
})

test('superagent_workspace archive-feature / unarchive-feature write and remove the marker', async () => {
  const base = await freshDir('feature-state-archive')
  const root = join(base, 'archive-ws')
  const agent = await createBoundLead(base, 'feature-state-archive-agent', root, 'Feature Archive Workspace')
  const canonical = await realpath(root)

  await writeFeature(root, 'done-feature', [
    { number: '01', title: 'Done task', execution: 'done' },
  ])
  await writeFeature(root, 'ready-feature', [
    { number: '01', title: 'Ready task', execution: 'pending' },
  ])
  const reviewsPath = join(host.home, 'data', 'dsh-superagent-workbench', 'reviews.json')
  await mkdir(dirname(reviewsPath), { recursive: true })
  let reviews = { version: 1, reviews: {} }
  try {
    reviews = JSON.parse(await readFile(reviewsPath, 'utf8'))
  } catch (error) {
    if (!(error && typeof error === 'object' && error.code === 'ENOENT')) throw error
  }
  reviews.reviews[`${canonical}\u0000done-feature`] = {
    workspace: canonical,
    feature: 'done-feature',
    reviewer: 'main-controller',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: 'Looks good.',
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: ['done-feature/01'],
    cycle: 1,
    recordedAt: '2026-12-18T00:00:00.000Z',
    file: '.scratch/done-feature/reviews/main-controller.md',
    referenceTaskId: 'done-feature/01',
    requestFingerprint: 'fp',
  }
  await writeFile(reviewsPath, `${JSON.stringify(reviews)}\n`, 'utf8')

  const before = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(before.isError, false, before.text)
  assert.deepEqual(before.result.value.features.map(feature => feature.feature), ['done-feature', 'ready-feature'])
  assert.equal('archived' in before.result.value, false, 'the status tool Workspace output has no archived section')

  // Only a stage=done feature may be archived; the refusal is readable.
  const refused = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature: 'ready-feature',
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /only a feature in stage "done" can be archived/u)
  assert.match(refused.text, /"ready"/u)
  await assert.rejects(() => stat(join(root, '.scratch', 'ready-feature', '.archive.json')))

  const archived = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature: 'done-feature',
  })
  assert.equal(archived.isError, false, archived.text)
  assert.equal(archived.result.value.archived, true)
  assert.equal(archived.result.value.feature, 'done-feature')
  assert.equal(archived.result.value.archivedBy, agent.id)
  const marker = JSON.parse(await readFile(join(root, '.scratch', 'done-feature', '.archive.json'), 'utf8'))
  assert.equal(marker.archivedBy, agent.id)
  assert.equal(marker.archivedAt, archived.result.value.archivedAt)
  assert.equal(typeof marker.archivedAt, 'string')

  // Full reads skip the archived feature with no archived section in the
  // status output; the explicit single-feature read still returns it with the
  // archived flag and its cold-ticket projection. The state route returns the
  // shared Workspace projection, which keeps only the archived feature names.
  const after = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(after.isError, false, after.text)
  assert.deepEqual(after.result.value.features.map(feature => feature.feature), ['ready-feature'])
  assert.equal('archived' in after.result.value, false, 'the status tool Workspace output has no archived section')
  const one = await callTool(ctx, agent, STATUS_TOOL, { feature: 'done-feature' })
  assert.equal(one.isError, false, one.text)
  assert.equal(one.result.value.stage, 'done')
  assert.deepEqual(one.result.value.flags, ['archived'])
  const route = await readRoute({ sessionId: agent.id, action: 'state' })
  assert.equal(route.status, 200, route.text)
  assert.deepEqual(route.value, { ...after.result.value, archived: [{ feature: 'done-feature' }] },
    'the state route returns the shared projection with name-only archived references')
  assert.deepEqual(Object.keys(route.value.archived[0]), ['feature'],
    'the shared archived reference carries no tasks, counts or flags and no cold content')

  const restored = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'unarchive-feature',
    feature: 'done-feature',
  })
  assert.equal(restored.isError, false, restored.text)
  assert.equal(restored.result.value.archived, false)
  await assert.rejects(() => stat(join(root, '.scratch', 'done-feature', '.archive.json')))
  const restoredState = await callTool(ctx, agent, STATUS_TOOL, { feature: 'done-feature' })
  assert.equal(restoredState.isError, false, restoredState.text)
  assert.equal(restoredState.result.value.stage, 'done')
  assert.deepEqual(restoredState.result.value.flags, [])
})

test('superagent_status skips a legacy marker-only archived feature while an explicit feature read still works', async () => {
  const base = await freshDir('feature-state-legacy-archive')
  const root = join(base, 'legacy-ws')
  const agent = await createBoundLead(base, 'feature-state-legacy-agent', root, 'Legacy Archive Workspace')
  const canonical = await realpath(root)

  await writeFeature(root, 'legacy-done', [
    { number: '01', title: 'Done legacy task', execution: 'done' },
  ])
  await writeFeature(root, 'ready-feature', [
    { number: '01', title: 'Ready task', execution: 'pending' },
  ])
  // The legacy archived feature keeps an over-budget spec and its ticket in
  // the live directory; only the marker was ever added. If a full read derived
  // it, the sweep would report the over-budget spec.
  await writeFile(
    join(root, '.scratch', 'legacy-done', 'spec.md'),
    `${Array.from({ length: 220 }, (_, index) => `- legacy spec line ${index + 1}`).join('\n')}\n`,
    'utf8',
  )
  await writeFile(
    join(root, '.scratch', 'legacy-done', '.archive.json'),
    `${JSON.stringify({
      archivedAt: '2026-12-19T10:00:00.000Z',
      archivedBy: agent.id,
      feature: 'legacy-done',
      workspace: canonical,
    })}\n`,
    'utf8',
  )
  assert.equal((await stat(join(root, '.scratch', 'legacy-done', 'spec.md'))).isFile(), true,
    'the legacy spec stays readable in the live directory')
  assert.equal((await stat(join(root, '.scratch', 'legacy-done', 'issues', '01-task.md'))).isFile(), true,
    'the legacy ticket stays readable in the live directory')

  const whole = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(whole.isError, false, whole.text)
  assert.equal('archived' in whole.result.value, false, 'the status tool Workspace output has no archived section')
  assert.deepEqual(whole.result.value.features.map(feature => feature.feature), ['ready-feature'])
  assert.deepEqual(whole.result.value.hygiene, { count: 0 },
    'the legacy archived over-budget spec is skipped before the sweep derives anything')
  assert.deepEqual(whole.result.value.retro, { lastRetroAt: null, doneSince: 0 })

  const route = await readRoute({ sessionId: agent.id, action: 'state' })
  assert.equal(route.status, 200, route.text)
  assert.deepEqual(route.value, { ...whole.result.value, archived: [{ feature: 'legacy-done' }] },
    'the state route shares the projection but keeps only the name of the legacy archived feature')

  const one = await callTool(ctx, agent, STATUS_TOOL, { feature: 'legacy-done' })
  assert.equal(one.isError, false, one.text)
  assert.equal(one.result.value.stage, 'unreviewed')
  assert.deepEqual(one.result.value.flags, ['archived'])
  assert.equal(one.result.value.hasSpec, true)
  assert.deepEqual(one.result.value.counts, { total: 1, done: 1, blocked: 0, ready: 0 })
  assert.equal(one.result.value.specBudget?.lines, 220,
    'the explicit read still reads the legacy live spec and its size')
})

test('the read route reports a dependency cycle with the full path, not "no ready ticket"', async () => {
  const base = await freshDir('feature-state-cycle')
  const root = join(base, 'cycle-ws')
  const agent = await createBoundLead(base, 'feature-state-cycle-agent', root, 'Cycle Workspace')
  await writeFeature(root, 'cyclic', [
    { number: '01', title: 'First', execution: 'pending', blockedBy: '02' },
    { number: '02', title: 'Second', execution: 'pending', blockedBy: '03' },
    { number: '03', title: 'Third', execution: 'pending', blockedBy: '01' },
    { number: '04', title: 'Dangling', execution: 'pending', blockedBy: '99' },
  ])

  const state = await callTool(ctx, agent, STATUS_TOOL, { feature: 'cyclic' })
  assert.equal(state.isError, false, state.text)
  const verdict = state.result.value.schedulability
  assert.equal(verdict.feature, 'cyclic')
  assert.equal(verdict.schedulable, false)
  assert.equal(verdict.reason, 'dependency-cycle')
  assert.equal(verdict.nextStep, 'fix-dependencies')
  assert.equal(verdict.problems[0].code, 'dependency-cycle')
  assert.equal(verdict.problems[0].detail, '01 → 02 → 03 → 01')
  assert.equal(
    verdict.problems.some(problem => problem.code === 'dependency-unresolved'
      && /unresolved blocker "99"/u.test(problem.detail)),
    true,
    'the dangling reference stays readable beside the cycle',
  )

  // The panel's role-scoped read carries exactly the same projection: one
  // verdict, one set of copy, no second wording of "nothing to run".
  const route = await readRoute({ sessionId: agent.id, action: 'state' })
  assert.equal(route.status, 200, route.text)
  assert.deepEqual(route.value.features[0].schedulability, verdict)

  // A `done` ticket prunes itself from the live graph, so the very next read
  // recovers without clearing anything.
  await writeFeature(root, 'cyclic', [
    { number: '01', title: 'First', execution: 'done', blockedBy: '02' },
    { number: '02', title: 'Second', execution: 'pending', blockedBy: '03' },
    { number: '03', title: 'Third', execution: 'pending', blockedBy: '01' },
    { number: '04', title: 'Dangling', execution: 'pending', blockedBy: '99' },
  ])
  const afterDone = await callTool(ctx, agent, STATUS_TOOL, { feature: 'cyclic' })
  assert.equal(afterDone.isError, false, afterDone.text)
  assert.notEqual(afterDone.result.value.schedulability.reason, 'dependency-cycle')
  assert.equal(afterDone.result.value.schedulability.reason, 'dependency-unresolved')
})

/** A ticket whose measured line count reaches `lines`. */
function longTicket(number, title, execution, lines) {
  let text = stateTicket(number, title, execution)
  while (text.split('\n').length - 1 < lines) {
    text += `- filler ${text.split('\n').length}\n`
  }
  return text
}

async function readFileOrNull(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
}

test('the hygiene count rides on the status read and the detail entry names the groups without sending', async () => {
  const base = await freshDir('hygiene-route')
  const root = join(base, 'feat-hygiene')
  const agent = await createBoundLead(base, 'hygiene-route-agent', root, 'Hygiene Workspace')
  const canonical = await realpath(root)

  // One anomaly per aimed group: an over-budget spec that also references a
  // deleted path, an over-budget ticket and a ticket blocked by a missing
  // ticket number.
  await writeFeature(root, 'alpha', [
    { number: '01', title: 'Stale reference', execution: 'pending', blockedBy: '09' },
    { number: '02', title: 'Long ticket', execution: 'pending' },
  ])
  await writeFile(
    join(root, '.scratch', 'alpha', 'spec.md'),
    `# alpha\n\nSee \`src/gone.ts\`.\n${Array.from({ length: 220 }, (_, index) => `- spec line ${index + 1}`).join('\n')}\n`,
    'utf8',
  )
  await writeFile(
    join(root, '.scratch', 'alpha', 'issues', '02-task.md'),
    longTicket('02', 'Long ticket', 'pending', 61),
    'utf8',
  )

  // A counting fake gateway: the sweep must never invoke it.
  const sends = []
  const { defineTool } = await import('@deepseek-ai/dsh-tools')
  const disposeGateway = ctx.tools.register(defineTool({
    name: 'feishu_send_to_chat',
    description: 'Fake Feishu gateway used by the hygiene sweep host test.',
    parameters: {
      chat: { type: 'string', required: true },
      text: { type: 'string', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          chat: { type: 'string' },
          messageId: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `sent to ${String(value.chat)}` }],
    },
    async execute(args) {
      sends.push(args)
      return { ok: true, chat: args.chat, messageId: 'om_fake_message' }
    },
  }))

  try {
    const dataDirectory = join(host.home, 'data', 'dsh-superagent-workbench')
    const notificationsPath = join(dataDirectory, 'notifications.json')
    const workspaceBefore = await snapshotDirectory(root)
    const notificationsBefore = await readFileOrNull(notificationsPath)
    const sendCountBefore = sends.length

    // The status read carries only the count and pushes nothing.
    const status = await callTool(ctx, agent, STATUS_TOOL, {})
    assert.equal(status.isError, false, status.text)
    assert.equal(status.result.value.workspace, canonical)
    assert.deepEqual(status.result.value.hygiene, { count: 4 })

    // The on-demand detail names every anomaly and keeps the same count.
    const detail = await callTool(ctx, agent, pluginModule.HYGIENE_TOOL_NAME, {})
    assert.equal(detail.isError, false, detail.text)
    const sweep = detail.result.value
    assert.equal(sweep.workspace, canonical)
    assert.equal(sweep.count, status.result.value.hygiene.count)
    assert.equal(sweep.zombieDays, 90)
    assert.deepEqual(sweep.groups.specOverBudget.map(row => row.feature), ['alpha'])
    assert.ok(sweep.groups.specOverBudget[0].lineExcess > 0, 'the excess is named, not only the size')
    assert.deepEqual(sweep.groups.ticketOverBudget.map(row => row.ticket), ['02'])
    assert.deepEqual(
      sweep.groups.danglingReferences.map(row => row.kind).sort(),
      ['missing-path', 'missing-ticket'],
    )
    assert.ok(
      sweep.groups.danglingReferences.every(row => row.feature === 'alpha'),
      'every dangling row names the feature',
    )
    assert.deepEqual(sweep.groups.zombieTickets, [])
    assert.deepEqual(sweep.groups.shouldArchive, [])
    assert.deepEqual(sweep.groups.unconvertedCandidates, [])

    // Repeated reads are stable, and neither entry sent a message or wrote.
    assert.deepEqual((await callTool(ctx, agent, pluginModule.HYGIENE_TOOL_NAME, {})).result.value, sweep)
    assert.equal(sends.length, sendCountBefore, 'the sweep never called the notification gateway')
    assert.equal(await readFileOrNull(notificationsPath), notificationsBefore,
      'no notification state was written')
    assert.deepEqual(await snapshotDirectory(root), workspaceBefore,
      'the sweep wrote no ticket, spec or .scratch file')

    // Fix every anomaly: the count and the detail decrease together.
    await writeFeature(root, 'alpha', [
      { number: '01', title: 'Stale reference', execution: 'pending' },
      { number: '02', title: 'Long ticket', execution: 'pending' },
    ])
    await writeFile(join(root, '.scratch', 'alpha', 'spec.md'), '# alpha\n', 'utf8')

    const fixed = await callTool(ctx, agent, STATUS_TOOL, {})
    assert.equal(fixed.isError, false, fixed.text)
    assert.deepEqual(fixed.result.value.hygiene, { count: 0 })
    const fixedDetail = await callTool(ctx, agent, pluginModule.HYGIENE_TOOL_NAME, {})
    assert.equal(fixedDetail.isError, false, fixedDetail.text)
    assert.equal(fixedDetail.result.value.count, 0)
    for (const group of Object.values(fixedDetail.result.value.groups)) {
      assert.deepEqual(group, [], 'every group is empty after the fix')
    }
    assert.equal(sends.length, sendCountBefore, 'fixing the anomalies sends nothing either')
  } finally {
    disposeGateway()
  }
})


test('status and hygiene carry the Workspace retro read model and the due hint follows the ledger cursor', async () => {
  const base = await freshDir('retro-route')
  const root = join(base, 'feat-retro')
  const agent = await createBoundLead(base, 'retro-route-agent', root, 'Retro Workspace')
  const canonical = await realpath(root)
  await writeFeature(root, 'done-feature', [
    { number: '01', title: 'Done task', execution: 'done' },
  ])

  const dataDirectory = join(host.home, 'data', STATE_DIR)
  const reviewsPath = join(dataDirectory, 'reviews.json')
  await mkdir(dataDirectory, { recursive: true })
  let reviews = { version: 1, reviews: {} }
  try {
    reviews = JSON.parse(await readFile(reviewsPath, 'utf8'))
  } catch (error) {
    if (!(error && typeof error === 'object' && error.code === 'ENOENT')) throw error
  }
  reviews.reviews[`${canonical}\u0000done-feature`] = {
    workspace: canonical,
    feature: 'done-feature',
    reviewer: 'main-controller',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: 'Looks good.',
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: ['done-feature/01'],
    cycle: 1,
    recordedAt: '2026-12-20T00:00:00.000Z',
    file: '.scratch/done-feature/reviews/main-controller.md',
    referenceTaskId: 'done-feature/01',
    requestFingerprint: 'fp-retro',
  }
  await writeFile(reviewsPath, `${JSON.stringify(reviews)}\n`, 'utf8')

  const retroPath = join(dataDirectory, 'retro.json')
  const retroBefore = await readFileOrNull(retroPath)
  try {
    // No ledger file: the defaults count every done feature and the hint is on.
    const before = await callTool(ctx, agent, STATUS_TOOL, {})
    assert.equal(before.isError, false, before.text)
    assert.deepEqual(before.result.value.retro.lastRetroAt, null)
    assert.equal(before.result.value.retro.doneSince, 1)
    assert.equal(before.result.value.retro.hint,
      'Since the last retro, 1 feature became done; you can run /workspace-retro.')

    const detail = await callTool(ctx, agent, pluginModule.HYGIENE_TOOL_NAME, {})
    assert.equal(detail.isError, false, detail.text)
    assert.deepEqual(detail.result.value.retro, before.result.value.retro,
      'the hygiene detail carries the same retro object')
    assert.equal(detail.result.value.count, before.result.value.hygiene.count,
      'hygiene.count still counts the same six groups')

    // The cursor at the latest doneAt leaves N=0: the model stays, the hint goes.
    await writeFile(retroPath, `${JSON.stringify({
      version: 1,
      lastRetroAt: '2026-12-20T00:00:00.000Z',
      candidates: [],
    })}\n`, 'utf8')
    const after = await callTool(ctx, agent, STATUS_TOOL, {})
    assert.equal(after.isError, false, after.text)
    assert.equal(after.result.value.retro.lastRetroAt, '2026-12-20T00:00:00.000Z')
    assert.equal(after.result.value.retro.doneSince, 0)
    assert.equal(after.result.value.retro.hint, undefined)
    const detailAfter = await callTool(ctx, agent, pluginModule.HYGIENE_TOOL_NAME, {})
    assert.deepEqual(detailAfter.result.value.retro, after.result.value.retro)
  } finally {
    if (retroBefore === null) await rm(retroPath, { force: true })
    else await writeFile(retroPath, retroBefore, 'utf8')
  }
})
