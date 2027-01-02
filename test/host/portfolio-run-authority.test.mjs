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

const MAX_DEPTH_PATCH = `- id: subagent
  config:
    maxDepth: 2
`

const STATE_DIR = 'dsh-superagent-workbench'

let host
let ctx
let controllerSessionId
const handles = []
const startedGrants = new Set()
const handledWakes = new Map()
const workerBehaviors = {}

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
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function newAgent(targetCtx, sessionId, cwd) {
  const handle = await targetCtx.agents.create({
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

async function createBoundWorkspace(label) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: `feature/${label}` }],
  })
  const agent = await newAgent(ctx, `${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  const { realpath } = await import('node:fs/promises')
  return { base, workspace: await realpath(workspace), agent }
}

async function seedReadyFeature(workspace, feature) {
  const directory = join(workspace, '.scratch', feature)
  await mkdir(join(directory, 'issues'), { recursive: true })
  await writeFile(join(directory, 'spec.md'), `# ${feature} spec\n\nBuild the widget.\n`, 'utf8')
  await writeFile(join(directory, 'issues', '01-build-widget.md'), ticketBody('01', 'Build widget'), 'utf8')
}

/** A ticket whose Execution is done, so its feature can reach stage `done`. */
function doneTicket(number, title) {
  return `# ${number}: ${title}

**What to build:** ${title}.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** done
**Worker:** none
**Reports:** none
`
}

/** Write the current passing overall review that lets a done feature be archived. */
async function writeHostPassReview(workspace, feature, taskId) {
  const statePath = join(host.home, 'data', STATE_DIR, 'reviews.json')
  await mkdir(join(host.home, 'data', STATE_DIR), { recursive: true })
  let state = { version: 1, reviews: {} }
  try {
    state = JSON.parse(await readFile(statePath, 'utf8'))
  } catch (error) {
    if (!(error && typeof error === 'object' && error.code === 'ENOENT')) throw error
  }
  state.reviews[`${workspace}\u0000${feature}`] = {
    workspace,
    feature,
    reviewer: 'main-controller',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: 'Looks good.',
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: [taskId],
    cycle: 1,
    recordedAt: '2026-12-20T00:00:00.000Z',
    file: `.scratch/${feature}/reviews/main-controller.md`,
    referenceTaskId: taskId,
    requestFingerprint: 'fp',
  }
  await writeFile(statePath, `${JSON.stringify(state)}\n`, 'utf8')
}

/** Seed a done feature with a current pass review, ready for archive-feature. */
async function seedDoneFeature(workspace, feature) {
  const directory = join(workspace, '.scratch', feature)
  await mkdir(join(directory, 'issues'), { recursive: true })
  await writeFile(join(directory, 'spec.md'), `# ${feature} spec\n\nBuild the widget.\n`, 'utf8')
  await writeFile(join(directory, 'issues', '01-build-widget.md'), doneTicket('01', 'Build widget'), 'utf8')
  await writeHostPassReview(workspace, feature, `${feature}/01`)
}

async function ensureController() {
  if (controllerSessionId !== undefined) return ctx.agents.get(controllerSessionId)
  const anchorBase = await freshDir('authority-anchor')
  const anchor = await newAgent(ctx, 'authority-anchor-main', anchorBase)
  const first = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(first.ok, true, first.text)
  controllerSessionId = first.value.sessionId
  await waitIdle(ctx.agents.get(controllerSessionId))
  return ctx.agents.get(controllerSessionId)
}

async function invokeWorkspaceBatch(controller, text = '/workspace-dispatch') {
  controller.followup({
    id: `workspace-dispatch-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await controller.whenIdle()
  assert.ok(
    controller.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === 'workspace-dispatch'),
    'the real Host injected the workspace-dispatch skill for the human invocation',
  )
}

function authorityStatePath() {
  return join(host.home, 'data', STATE_DIR, 'portfolio-run-authority.json')
}

async function importAuthority() {
  return await import(pathToFileURL(join(host.workspace, 'lib', 'portfolio-run-authority.js')).href)
}

async function grantAuthority(scope, grantedBy = 'human:owner') {
  const { PortfolioRunAuthorityStore, grantPortfolioRunAuthority } = await importAuthority()
  return await new PortfolioRunAuthorityStore().run(async (state) => (
    grantPortfolioRunAuthority(state, { scope, grantedBy })
  ))
}

async function revokeAuthority(revokedBy = 'human:owner', reason = 'human revoked the reusable run authority') {
  const { PortfolioRunAuthorityStore, revokePortfolioRunAuthority } = await importAuthority()
  return await new PortfolioRunAuthorityStore().run(async (state) => (
    revokePortfolioRunAuthority(state, { revokedBy, reason })
  ))
}

async function readAuthorityFile() {
  return JSON.parse(await readFile(authorityStatePath(), 'utf8'))
}

async function readJson(name, fallback) {
  try {
    return JSON.parse(await readFile(join(host.home, 'data', STATE_DIR, name), 'utf8'))
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return fallback
    throw error
  }
}

function runKey(workspace, feature) {
  return `${workspace}\u0000${feature}`
}

async function runRecord(workspace, feature) {
  const state = await readJson('runs.json', { runs: {} })
  return state.runs[runKey(workspace, feature)]
}

async function waitForRun(workspace, feature, status, label = `${feature} run ${status}`) {
  let last
  await waitUntil(async () => {
    last = await runRecord(workspace, feature)
    return last?.status === status
  }, label)
  return last
}

async function authorityStatus(controller) {
  const result = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'authority_status' })
  assert.equal(result.isError, false, result.text)
  return result.result.value
}

const reviewedGrants = new Set()

function installScriptedAdapter(targetCtx, targetHost, state, behaviors) {
  return (async () => {
    const { LlmAdapter } = await import(
      pathToFileURL(join(targetHost.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    const worker = scriptedWorker(behaviors)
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
          const handled = state.handledWakes.get(grantId) ?? 0
          if (wakes.length > handled) {
            state.handledWakes.set(grantId, wakes.length)
            const wakeGrantId = integrationWakeGrantId(wakes.at(-1))
            assert.ok(wakeGrantId, 'the Host wake message names the same run grant')
            assert.equal(wakeGrantId, grantId, 'the wake names this orchestrator\'s grant')
            yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
            return
          }
          if (!state.startedGrants.has(grantId)) {
            state.startedGrants.add(grantId)
            yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
            return
          }
          yield* emitText('orchestrator finished')
          return
        }
        yield* emitText('acknowledged')
      }
    }
    return targetCtx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
  })()
}

async function mountPlugin(targetCtx, targetHost) {
  const pluginModule = await import(pathToFileURL(join(targetHost.workspace, 'lib', 'index.js')).href)
  await targetCtx.plugin(pluginModule, pluginModule.Config({}))
}

before(async () => {
  host = await openRealHost({ extraPatch: MAX_DEPTH_PATCH })
  ctx = host.ctx
  await mountPlugin(ctx, host)
  await installScriptedAdapter(ctx, host, {
    startedGrants,
    handledWakes,
  }, workerBehaviors)
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

test('an in-scope run authority starts a run without a batch, an all scope covers every Workspace, and an out-of-scope pair is refused', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('authority-scope')
  const other = await createBoundWorkspace('authority-scope-other')
  await seedReadyFeature(target.workspace, 'alpha')
  await seedReadyFeature(target.workspace, 'beta')
  await seedReadyFeature(other.workspace, 'gamma')

  const record = await grantAuthority({
    kind: 'selected',
    items: [{ workspace: target.workspace, feature: 'alpha' }],
  })
  assert.equal(record.status, 'active')
  assert.equal(record.grantedBy, 'human:owner')
  assert.equal('expiresAt' in record, false, 'the durable run authority does not expire')

  // The controller reads the record back and the Host wrote it to plugin data.
  const status = await authorityStatus(controller)
  assert.equal(status.authority?.id, record.id)
  assert.equal(status.authority?.status, 'active')
  assert.deepEqual(status.authority?.scope, {
    kind: 'selected',
    items: [{ workspace: target.workspace, feature: 'alpha' }],
  })
  assert.equal(status.openDecisions.length, 5, 'the spec open questions are reported as pending')
  assert.match(status.message, /never expires/u)
  const stored = await readAuthorityFile()
  assert.equal(stored.version, 1)
  assert.equal(stored.authority.id, record.id)
  assert.equal(stored.authority.grantedAt, record.grantedAt)

  // Authority-only start: no batch is authorized for this pair.
  const started = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: target.workspace,
    feature: 'alpha',
    plan: [runPlan('alpha', '01')],
  })
  assert.equal(started.isError, false, started.text)
  assert.equal(started.result.value.authorizedBy, controllerSessionId)
  assert.equal(started.result.value.feature, 'alpha')
  const grantId = started.result.value.grantId
  assert.ok(grantId)
  assert.deepEqual(
    (await readJson('batches.json', { batches: {} })).batches,
    {},
    'an authority-only start needs no batch record',
  )
  await waitForRun(target.workspace, 'alpha', 'completed', 'the in-scope run to complete')

  const { RunGrantStore } = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  const grants = await new RunGrantStore().read()
  assert.equal(grants.grants[grantId].authorizedBy, controllerSessionId)
  assert.equal(grants.grants[grantId].workspace, target.workspace)
  assert.equal(grants.grants[grantId].feature, 'alpha')

  // A pair outside the selected scope and outside every batch is refused with
  // a readable reason naming both authorization sources.
  const refused = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: target.workspace,
    feature: 'beta',
    plan: [runPlan('beta', '01')],
  })
  assert.equal(refused.isError, true)
  assert.equal(errorCode(refused), 'batch-item-not-authorized')
  assert.match(refused.text, /durable run authority/u)
  assert.match(refused.text, /authorized batch/u)
  assert.match(refused.text, new RegExp(target.workspace.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
  assert.equal(await runRecord(target.workspace, 'beta'), undefined, 'the refused pair never started a run')
  const afterRefusal = await new RunGrantStore().read()
  assert.equal(
    Object.values(afterRefusal.grants).some(grant => grant.workspace === target.workspace && grant.feature === 'beta'),
    false,
    'the refused pair got no run grant',
  )

  // An all scope covers every Workspace's features without a batch.
  await grantAuthority({ kind: 'all' })
  const allStatus = await authorityStatus(controller)
  assert.deepEqual(allStatus.authority?.scope, { kind: 'all' })
  for (const [workspace, feature] of [[target.workspace, 'beta'], [other.workspace, 'gamma']]) {
    const delegated = await callTool(ctx, controller, PORTFOLIO_TOOL, {
      action: 'delegate',
      workspace,
      feature,
      plan: [runPlan(feature, '01')],
    })
    assert.equal(delegated.isError, false, delegated.text)
    await waitForRun(workspace, feature, 'completed', `the all-scope ${feature} run to complete`)
  }
})

test('the controller start authority is the union of the run authority and the authorized batch', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('authority-union')
  await seedReadyFeature(target.workspace, 'union-a')
  await seedReadyFeature(target.workspace, 'union-b')
  await seedReadyFeature(target.workspace, 'union-c')

  await grantAuthority({
    kind: 'selected',
    items: [{ workspace: target.workspace, feature: 'union-a' }],
  })
  await invokeWorkspaceBatch(controller)
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [
      { workspace: target.workspace, feature: 'union-a' },
      { workspace: target.workspace, feature: 'union-b' },
    ],
  })
  assert.equal(authorized.isError, false, authorized.text)
  const batchId = authorized.result.value.batch.id

  // union-a is covered by both sources: it starts through the authority while
  // its pending batch item is still marked started, so the batch stays honest.
  const authorityStarted = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: target.workspace,
    feature: 'union-a',
    plan: [runPlan('union-a', '01')],
  })
  assert.equal(authorityStarted.isError, false, authorityStarted.text)
  await waitForRun(target.workspace, 'union-a', 'completed', 'the union-a run to complete')
  await waitUntil(async () => {
    const status = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'batch_status', batchId })
    assert.equal(status.isError, false, status.text)
    return status.result.value.batches[0].items
      .find(item => item.feature === 'union-a')?.status === 'completed'
  }, 'the union-a batch item to fold the authority-started run')
  const folded = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'batch_status', batchId })
  const unionA = folded.result.value.batches[0].items.find(item => item.feature === 'union-a')
  assert.equal(unionA.grantId, authorityStarted.result.value.grantId)

  // union-b is only named by the batch: the batch half of the union starts it.
  const batchStarted = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    batchId,
    workspace: target.workspace,
    feature: 'union-b',
    plan: [runPlan('union-b', '01')],
  })
  assert.equal(batchStarted.isError, false, batchStarted.text)
  await waitForRun(target.workspace, 'union-b', 'completed', 'the union-b run to complete')

  // union-c is in neither source: refused even though other pairs are authorized.
  const refused = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: target.workspace,
    feature: 'union-c',
    plan: [runPlan('union-c', '01')],
  })
  assert.equal(refused.isError, true)
  assert.equal(errorCode(refused), 'batch-item-not-authorized')
  assert.match(refused.text, /covers/u)
  assert.match(refused.text, /no authorized batch names this pair/u)
  assert.equal(await runRecord(target.workspace, 'union-c'), undefined)
})

test('revoking the run authority only stops new starts while the running run finishes', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('authority-revoke')
  await seedReadyFeature(target.workspace, 'revoke-run')
  await seedReadyFeature(target.workspace, 'revoke-next')

  await grantAuthority({
    kind: 'selected',
    items: [
      { workspace: target.workspace, feature: 'revoke-run' },
      { workspace: target.workspace, feature: 'revoke-next' },
    ],
  })
  const gate = deferred()
  workerBehaviors['revoke-run/01'] = { gates: [gate.promise] }

  const started = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: target.workspace,
    feature: 'revoke-run',
    plan: [runPlan('revoke-run', '01')],
  })
  assert.equal(started.isError, false, started.text)
  const grantId = started.result.value.grantId
  await waitUntil(async () => (await runRecord(target.workspace, 'revoke-run'))?.status === 'running', 'the gated run to start')

  const revoked = await revokeAuthority()
  assert.ok(revoked)
  assert.equal(revoked.status, 'revoked')
  assert.ok(revoked.revokedAt)
  const status = await authorityStatus(controller)
  assert.equal(status.authority?.status, 'revoked')
  assert.match(status.message, /Revoking it only stops new runs/u)

  // A new authority-only start is refused, and no grant or run appears for it.
  const refused = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: target.workspace,
    feature: 'revoke-next',
    plan: [runPlan('revoke-next', '01')],
  })
  assert.equal(refused.isError, true)
  assert.equal(errorCode(refused), 'batch-item-not-authorized')
  assert.match(refused.text, /revoked/u)
  assert.equal(await runRecord(target.workspace, 'revoke-next'), undefined)

  // The already-started run keeps its grant and is untouched by the revoke.
  const { RunGrantStore } = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  const grants = await new RunGrantStore().read()
  assert.equal(grants.grants[grantId].status, 'started', 'the started grant is not revoked by the authority revoke')
  gate.resolve()
  await waitForRun(target.workspace, 'revoke-run', 'completed', 'the already-started run to complete')
})

test('an active run authority authorizes only the controller; the Domain Lead stays refused', async () => {
  const target = await createBoundWorkspace('authority-main')
  await seedReadyFeature(target.workspace, 'manual')
  await grantAuthority({ kind: 'all' })

  // The reusable authority belongs to the controller only: the Domain Lead
  // cannot produce a run grant at all any more.
  const refused = await callTool(ctx, target.agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'manual',
    plan: [runPlan('manual', '01')],
  })
  assert.equal(refused.isError, true)
  assert.equal(errorCode(refused), 'DOMAIN_LEAD_TOOL_NOT_ALLOWED')
  assert.match(refused.text, /Portfolio Controller/u)
  const { RunGrantStore } = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  assert.equal(
    Object.values((await new RunGrantStore().read()).grants)
      .some(grant => grant.workspace === target.workspace && grant.feature === 'manual'),
    false,
    'the authority never issues a grant for the Domain Lead',
  )

  // Even a human /workspace-dispatch invocation in the Domain Lead
  // no longer authorizes anything: run authorization converged on the controller.
  target.agent.followup({
    id: 'workspace-dispatch-main',
    role: 'user',
    content: [{ type: 'text', text: '/workspace-dispatch' }],
    source: { kind: 'user' },
  })
  await target.agent.whenIdle()
  assert.ok(
    target.agent.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === 'workspace-dispatch'),
    'the real Host injected the human /workspace-dispatch invocation',
  )
  const again = await callTool(ctx, target.agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'manual',
    plan: [runPlan('manual', '01')],
  })
  assert.equal(again.isError, true)
  assert.equal(errorCode(again), 'DOMAIN_LEAD_TOOL_NOT_ALLOWED')
  assert.equal(
    Object.values((await new RunGrantStore().read()).grants)
      .some(grant => grant.workspace === target.workspace && grant.feature === 'manual'),
    false,
    'an invocation in the Domain Lead issues no grant either',
  )
})

test('the run authority survives a real Host restart and is read back on the next controller call', async () => {
  const firstHost = await openRealHost({ keepHome: true, extraPatch: MAX_DEPTH_PATCH })
  let firstSessionId
  let workspace
  let record
  try {
    const firstCtx = firstHost.ctx
    await mountPlugin(firstCtx, firstHost)
    const firstAdapterDispose = await installScriptedAdapter(firstCtx, firstHost, {
      startedGrants: new Set(),
      handledWakes: new Map(),
    }, {})
    try {
      const anchorBase = await mkdtemp(join(firstHost.home, 'restart-authority-anchor-'))
      const anchor = await firstCtx.agents.create({
        sessionId: 'restart-authority-anchor',
        meta: { cwd: anchorBase },
        agentOptions: { provider: 'harness-fake', model: 'fake-model' },
      })
      try {
        const ensured = await callPanel(firstCtx, anchor.agent, { action: 'controller-session' })
        assert.equal(ensured.ok, true, ensured.text)
        firstSessionId = ensured.value.sessionId
        await waitIdle(firstCtx.agents.get(firstSessionId))

        const base = await mkdtemp(join(firstHost.home, 'restart-authority-workspace-'))
        workspace = join(base, 'workspace')
        await createWorkbenchWorkspace(workspace, {
          title: 'restart authority workbench',
          repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/restart-authority' }],
        })
        const { realpath } = await import('node:fs/promises')
        workspace = await realpath(workspace)
        const mainHandle = await firstCtx.agents.create({
          sessionId: 'restart-authority-main',
          meta: { cwd: base },
          agentOptions: { provider: 'harness-fake', model: 'fake-model' },
        })
        try {
          const entered = await callTool(firstCtx, mainHandle.agent, WORKSPACE_TOOL, {
            action: 'enter',
            path: workspace,
          })
          assert.equal(entered.isError, false, entered.text)
          const directory = join(workspace, '.scratch', 'resume')
          await mkdir(join(directory, 'issues'), { recursive: true })
          await writeFile(join(directory, 'spec.md'), '# resume spec\n\nResume after restart.\n', 'utf8')
          await writeFile(join(directory, 'issues', '01-build-widget.md'), ticketBody('01', 'Build widget'), 'utf8')

          const { PortfolioRunAuthorityStore, grantPortfolioRunAuthority } = await import(
            pathToFileURL(join(firstHost.workspace, 'lib', 'portfolio-run-authority.js')).href
          )
          record = await new PortfolioRunAuthorityStore().run(async (state) => (
            grantPortfolioRunAuthority(state, {
              scope: { kind: 'selected', items: [{ workspace, feature: 'resume' }] },
              grantedBy: 'human:owner',
            })
          ))
          await firstCtx.sessionPersistence.flush()
        } finally {
          await mainHandle.dispose()
        }
      } finally {
        await anchor.dispose()
      }
    } finally {
      firstAdapterDispose()
    }
  } finally {
    await firstHost.close()
  }

  const secondHost = await openRealHost({ home: firstHost.home, extraPatch: MAX_DEPTH_PATCH })
  let secondCtx
  let secondAnchor
  let resumed
  try {
    secondCtx = secondHost.ctx
    await mountPlugin(secondCtx, secondHost)
    await installScriptedAdapter(secondCtx, secondHost, {
      startedGrants: new Set(),
      handledWakes: new Map(),
    }, {})

    const anchorBase = await mkdtemp(join(secondHost.home, 'restart-authority-anchor-second-'))
    secondAnchor = await secondCtx.agents.create({
      sessionId: 'restart-authority-anchor-second',
      meta: { cwd: anchorBase },
      agentOptions: { provider: 'harness-fake', model: 'fake-model' },
    })
    const ensured = await callPanel(secondCtx, secondAnchor.agent, { action: 'controller-session' })
    assert.equal(ensured.ok, true, ensured.text)
    assert.equal(ensured.value.sessionId, firstSessionId, 'the one controller Session survives the restart')

    // The controller-session panel call or auto-scheduler may already have
    // resumed (or be mid-flight resuming) the persisted Session into
    // secondCtx.agents; reuse it instead of racing on a second write handle.
    let controllerAgent = secondCtx.agents.get(firstSessionId)
    if (controllerAgent === undefined) {
      try {
        resumed = await secondCtx.agents.resume({
          resumeSessionId: firstSessionId,
          agentOptions: { provider: 'harness-fake', model: 'fake-model' },
        })
        controllerAgent = resumed.agent
      } catch (error) {
        if (error?.name !== 'SessionAlreadyOwnedError') throw error
        await waitUntil(
          () => {
            controllerAgent = secondCtx.agents.get(firstSessionId)
            return controllerAgent !== undefined
          },
          'the in-flight controller Session resume to finish',
        )
      }
    }
    await waitIdle(controllerAgent)
    const status = await callTool(secondCtx, controllerAgent, PORTFOLIO_TOOL, { action: 'authority_status' })
    assert.equal(status.isError, false, status.text)
    const authority = status.result.value.authority
    assert.equal(authority.id, record.id, 'the granted authority is read back after the restart')
    assert.equal(authority.grantedBy, 'human:owner')
    assert.equal(authority.grantedAt, record.grantedAt)
    assert.equal(authority.status, 'active')
    assert.deepEqual(authority.scope, {
      kind: 'selected',
      items: [{ workspace, feature: 'resume' }],
    })

    const delegated = await callTool(secondCtx, controllerAgent, PORTFOLIO_TOOL, {
      action: 'delegate',
      workspace,
      feature: 'resume',
      plan: [runPlan('resume', '01')],
    })
    assert.equal(delegated.isError, false, delegated.text)
    assert.equal(delegated.result.value.authorizedBy, firstSessionId)
    const key = `${workspace}\u0000resume`
    let resumedRun
    await waitUntil(
      () => readFile(join(secondHost.home, 'data', STATE_DIR, 'runs.json'), 'utf8')
        .then(JSON.parse)
        .then((current) => {
          resumedRun = current.runs[key]
          return resumedRun?.status === 'completed'
        })
        .catch(() => false),
      'the resumed authority run to complete',
    )
    assert.equal(resumedRun?.grantId, delegated.result.value.grantId)
  } finally {
    await resumed?.dispose()
    await secondAnchor?.dispose()
    await secondHost.close()
  }
})

async function callAuthority(agent, payload) {
  const execution = await ctx.commands.execute(
    agent,
    `/superagent-authority ${JSON.stringify(payload)}`,
    [],
    new AbortController().signal,
  )
  if (execution === undefined) return { ok: false, text: 'command not registered', value: undefined }
  const result = execution.result
  if (result.kind === 'error') return { ok: false, text: result.text, value: undefined }
  let value
  try {
    value = JSON.parse(result.text ?? '')
  } catch {
    value = undefined
  }
  return { ok: true, text: result.text ?? '', value }
}

test('the human-only authority command grants and revokes, and a model grant is refused', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('authority-entry')
  await seedReadyFeature(target.workspace, 'entry-a')
  await seedReadyFeature(target.workspace, 'entry-b')

  // The panel's scope options come from the same human command.
  const options = await callAuthority(target.agent, { action: 'options' })
  assert.equal(options.ok, true, options.text)
  const optionRow = options.value.workspaces.find(workspace => workspace.root === target.workspace)
  assert.ok(optionRow, 'the command lists the known Workspace')
  assert.deepEqual(optionRow.features.sort(), ['entry-a', 'entry-b'])

  // The human command grants the Task 01 record with a selected scope.
  const granted = await callAuthority(target.agent, {
    action: 'grant',
    scope: { kind: 'selected', items: [{ workspace: target.workspace, feature: 'entry-a' }] },
  })
  assert.equal(granted.ok, true, granted.text)
  assert.equal(granted.value.status, 'granted')
  assert.equal(granted.value.authority.status, 'active')
  assert.equal(granted.value.authority.grantedBy, 'human')
  assert.equal('expiresAt' in granted.value.authority, false, 'the authority never expires')
  assert.deepEqual(granted.value.authority.scope, {
    kind: 'selected',
    items: [{ workspace: target.workspace, feature: 'entry-a' }],
  })
  const stored = await readAuthorityFile()
  assert.equal(stored.version, 1)
  assert.equal(stored.authority.id, granted.value.authority.id)
  assert.deepEqual(stored.authority.scope, granted.value.authority.scope)

  // The controller and the panel read the same record and scope back.
  const status = await authorityStatus(controller)
  assert.equal(status.authority?.id, granted.value.authority.id)
  assert.equal(status.authority?.status, 'active')
  assert.deepEqual(status.authority?.scope, {
    kind: 'selected',
    items: [{ workspace: target.workspace, feature: 'entry-a' }],
  })
  assert.equal(status.openDecisions.length, 5, 'the spec open items remain pending')

  // The granted scope starts a run without any batch. Gate the Worker so the
  // command revoke can be observed while this run is still in flight.
  const gate = deferred()
  workerBehaviors['entry-a/01'] = { gates: [gate.promise] }
  const started = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: target.workspace,
    feature: 'entry-a',
    plan: [runPlan('entry-a', '01')],
  })
  assert.equal(started.isError, false, started.text)
  await waitUntil(
    async () => (await runRecord(target.workspace, 'entry-a'))?.status === 'running',
    'the command-authorized run to start',
  )

  // A model-facing call has no grant action: the only controller tool refuses it.
  const modelToolGrant = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'authority_grant',
    scope: { kind: 'all' },
  })
  assert.equal(modelToolGrant.isError, true, 'the controller tool has no grant action')
  assert.equal(
    (await readAuthorityFile()).authority.id,
    granted.value.authority.id,
    'the refused controller-tool call changed nothing',
  )

  // Even the internal operations refuse a grant without the human command record.
  const { PortfolioAuthorityError, createPortfolioRunAuthorityOperations } = await import(
    pathToFileURL(join(host.workspace, 'lib', 'portfolio-run-authority-operations.js')).href
  )
  const operations = createPortfolioRunAuthorityOperations(ctx, {
    workspace: { list: async () => ({ workspaces: [] }) },
  })
  await assert.rejects(
    operations.grant({
      agent: target.agent,
      commandId: 'cmd-model-forged',
      scope: { kind: 'all' },
    }),
    error => error instanceof PortfolioAuthorityError
      && error.code === 'human-command-required'
      && /model cannot grant itself/u.test(error.message),
  )
  assert.equal(
    (await readAuthorityFile()).authority.id,
    granted.value.authority.id,
    'the model-forged grant changed nothing',
  )

  // A human revoke only blocks new starts: the in-flight run keeps its grant.
  const revoked = await callAuthority(target.agent, { action: 'revoke' })
  assert.equal(revoked.ok, true, revoked.text)
  assert.equal(revoked.value.status, 'revoked')
  assert.ok(revoked.value.authority.revokedAt)
  const afterRevoke = await authorityStatus(controller)
  assert.equal(afterRevoke.authority?.status, 'revoked')
  const afterRevokeRun = await runRecord(target.workspace, 'entry-a')
  assert.ok(afterRevokeRun, 'the started run still exists after the command revoke')
  assert.notEqual(afterRevokeRun.status, 'stopped', 'the command revoke did not stop the run')
  assert.ok(
    afterRevokeRun.status === 'running' || afterRevokeRun.status === 'waiting-integration',
    `the command revoke left the started run active, not ${afterRevokeRun.status}`,
  )
  gate.resolve()
  await waitForRun(target.workspace, 'entry-a', 'completed', 'the already-started run to finish after the command revoke')
  const refused = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: target.workspace,
    feature: 'entry-b',
    plan: [runPlan('entry-b', '01')],
  })
  assert.equal(refused.isError, true)
  assert.equal(errorCode(refused), 'batch-item-not-authorized')
  assert.match(refused.text, /revoked/u)
  assert.equal(await runRecord(target.workspace, 'entry-b'), undefined, 'the revoked pair never started a run')
})


test('archive-feature clears the selected run-authority pair and unarchive never restores it', async () => {
  const target = await createBoundWorkspace('authority-archive-scope')
  const feature = 'archivable'
  const kept = 'kept-in-scope'
  await seedDoneFeature(target.workspace, feature)
  await seedDoneFeature(target.workspace, kept)

  const granted = await grantAuthority({
    kind: 'selected',
    items: [
      { workspace: target.workspace, feature },
      { workspace: target.workspace, feature: kept },
    ],
  }, 'human:owner')

  const archived = await callTool(ctx, target.agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature,
  })
  assert.equal(archived.isError, false, archived.text)
  assert.equal(archived.result.value.archived, true)
  assert.match(
    archived.result.value.message,
    /Removed the archived feature from the Portfolio Controller run authority's selected scope/u,
  )

  let authority = (await readAuthorityFile()).authority
  assert.deepEqual(authority.scope, {
    kind: 'selected',
    items: [{ workspace: target.workspace, feature: kept }],
  }, 'the archived pair leaves the selected scope; the other pair stays')
  assert.equal(authority.id, granted.id, 'the grant id is untouched')
  assert.equal(authority.grantedBy, 'human:owner', 'grantedBy is untouched')
  assert.equal(authority.grantedAt, granted.grantedAt, 'grantedAt is untouched')
  assert.equal(authority.status, 'active', 'status is untouched')

  // Unarchive restores the files, never the authorization.
  const restored = await callTool(ctx, target.agent, WORKSPACE_TOOL, {
    action: 'unarchive-feature',
    feature,
  })
  assert.equal(restored.isError, false, restored.text)
  assert.equal(restored.result.value.archived, false)
  authority = (await readAuthorityFile()).authority
  assert.deepEqual(authority.scope, {
    kind: 'selected',
    items: [{ workspace: target.workspace, feature: kept }],
  }, 'unarchiving leaves the pair out of scope; it must be granted again')

  // An all-features scope is never rewritten by the archive consequence.
  await grantAuthority({ kind: 'all' }, 'human:owner')
  const allBefore = (await readAuthorityFile()).authority
  const archivedAgain = await callTool(ctx, target.agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature,
  })
  assert.equal(archivedAgain.isError, false, archivedAgain.text)
  assert.equal(archivedAgain.result.value.archived, true)
  assert.deepEqual(await readAuthorityFile().then(state => state.authority), allBefore,
    'an all scope, its grant facts, updatedAt and status stay byte-for-byte the same')
})


/**
 * Hold the first shared-store `run` mutation that reports a successful archive
 * cleanup between its callback and its write. A concurrent grant / revoke then
 * has to queue behind it on the same store; a second PortfolioRunAuthorityStore
 * instance would read the pre-cleanup record and write a stale scope.
 */
async function holdArchiveCleanup(storeModule) {
  const reached = deferred()
  const release = deferred()
  const originalRun = storeModule.PortfolioRunAuthorityStore.prototype.run
  let held = false
  storeModule.PortfolioRunAuthorityStore.prototype.run = function (mutate) {
    return originalRun.call(this, async (state) => {
      const result = await mutate(state)
      if (!held && result === true) {
        held = true
        reached.resolve()
        await release.promise
      }
      return result
    })
  }
  return {
    reached: reached.promise,
    release: () => release.resolve(),
    restore: () => {
      storeModule.PortfolioRunAuthorityStore.prototype.run = originalRun
    },
  }
}

test('archive-feature cleanup shares the run-authority store with a concurrent union grant', async () => {
  const target = await createBoundWorkspace('authority-archive-race-grant')
  const feature = 'archivable'
  await seedDoneFeature(target.workspace, feature)
  await seedDoneFeature(target.workspace, 'kept-in-scope')
  const granted = await grantAuthority({
    kind: 'selected',
    items: [
      { workspace: target.workspace, feature },
      { workspace: target.workspace, feature: 'kept-in-scope' },
    ],
  }, 'human:owner')

  const storeModule = await importAuthority()
  const gate = await holdArchiveCleanup(storeModule)
  let archived
  let grantedWhileArchiving
  let grantSettled = false
  try {
    const archivePromise = callTool(ctx, target.agent, WORKSPACE_TOOL, {
      action: 'archive-feature',
      feature,
    })
    await gate.reached
    const grantPromise = callAuthority(target.agent, {
      action: 'grant',
      mode: 'union',
      scope: {
        kind: 'selected',
        items: [{ workspace: target.workspace, feature: 'granted-while-archiving' }],
      },
    })
    void grantPromise.then(() => {
      grantSettled = true
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(grantSettled, false,
      'the union grant waits behind the archive cleanup on the one shared store')
    gate.release()
    archived = await archivePromise
    grantedWhileArchiving = await grantPromise
  } finally {
    gate.release()
    gate.restore()
  }
  assert.equal(archived.isError, false, archived.text)
  assert.equal(archived.result.value.archived, true)
  assert.equal(grantedWhileArchiving.ok, true, grantedWhileArchiving.text)
  assert.equal(grantedWhileArchiving.value.status, 'granted')

  const authority = (await readAuthorityFile()).authority
  assert.equal(authority.status, 'active')
  assert.equal(authority.id, granted.id, 'the union kept the active record and its grant facts')
  assert.deepEqual(authority.scope, {
    kind: 'selected',
    items: [
      { workspace: target.workspace, feature: 'kept-in-scope' },
      { workspace: target.workspace, feature: 'granted-while-archiving' },
    ],
  }, 'the new grant survives and the archived pair is not restored')
})

test('archive-feature cleanup interleaved with a command revoke keeps the record revoked', async () => {
  const target = await createBoundWorkspace('authority-archive-race-revoke')
  const feature = 'archivable'
  await seedDoneFeature(target.workspace, feature)
  await seedDoneFeature(target.workspace, 'kept-in-scope')
  await grantAuthority({
    kind: 'selected',
    items: [
      { workspace: target.workspace, feature },
      { workspace: target.workspace, feature: 'kept-in-scope' },
    ],
  }, 'human:owner')

  const storeModule = await importAuthority()
  const gate = await holdArchiveCleanup(storeModule)
  let archived
  let revoked
  let revokeSettled = false
  try {
    const archivePromise = callTool(ctx, target.agent, WORKSPACE_TOOL, {
      action: 'archive-feature',
      feature,
    })
    await gate.reached
    const revokePromise = callAuthority(target.agent, { action: 'revoke' })
    void revokePromise.then(() => {
      revokeSettled = true
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(revokeSettled, false,
      'the revoke waits behind the archive cleanup on the one shared store')
    gate.release()
    archived = await archivePromise
    revoked = await revokePromise
  } finally {
    gate.release()
    gate.restore()
  }
  assert.equal(archived.isError, false, archived.text)
  assert.equal(archived.result.value.archived, true)
  assert.equal(revoked.ok, true, revoked.text)
  assert.equal(revoked.value.status, 'revoked')

  const authority = (await readAuthorityFile()).authority
  assert.equal(authority.status, 'revoked',
    'the archive cleanup did not write back its pre-revoke active record')
  assert.ok(authority.revokedAt)
  assert.equal(authority.revokedBy, 'human')
  assert.deepEqual(authority.scope, {
    kind: 'selected',
    items: [{ workspace: target.workspace, feature: 'kept-in-scope' }],
  }, 'only the archived pair was removed before the revoke; the revoke was not lost')
})
