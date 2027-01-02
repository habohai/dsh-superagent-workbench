import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
  createWorkbenchWorkspace,
  runGit,
} from './helpers/workspace-fixture.mjs'
import { enableTestOrchestratorRole } from './helpers/test-orchestrator-grant.mjs'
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
const TASK_TOOL = 'superagent_task'
const WORKER_TOOL = 'superagent_worker'
const AUTHORITY_COMMAND = 'superagent-authority'

const MAX_DEPTH_PATCH = `- id: subagent
  config:
    maxDepth: 2
`

const STATE_DIR = 'dsh-superagent-workbench'
const AUTO_KIND = 'SUPERAGENT_AUTO_SCHEDULE'
const SESSION_NOTIFICATION_SOURCE_KIND = 'superagent-session-notification'

let host
let ctx
let controllerSessionId
const handles = []
const autoState = {
  startedGrants: new Set(),
  handledWakes: new Map(),
  autoDelegated: new Set(),
  suppressAutoDelegation: new Set(),
  activeWorkers: 0,
  maxActiveWorkers: 0,
  prompts: 0,
  wakeStates: [],
}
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

function orchestratorPromptsOf(options) {
  return (options.messages ?? []).filter(message => message.role === 'user'
    && messageText({ messages: [message] }).includes('Superagent Run Orchestrator'))
}

function lastUserMessageText(options) {
  const userMessages = (options.messages ?? []).filter(message => message.role === 'user')
  return userMessages.length === 0 ? '' : messageText({ messages: [userMessages.at(-1)] })
}

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

async function waitUntil(predicate, label, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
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

async function seedFeatureDependency(workspace, feature, dependsOn) {
  await seedReadyFeature(workspace, feature)
  const spec = join(workspace, '.scratch', feature, 'spec.md')
  const current = await readFile(spec, 'utf8')
  await writeFile(spec, `${current}\n**Depends on:** ${dependsOn}\n`, 'utf8')
}

async function repairRequestsFor(workspace) {
  const state = await readJson('repair-requests.json', { version: 1, requests: {} })
  return Object.values(state.requests ?? {}).filter(request => request.workspace === workspace)
}

async function seedReadyFeature(workspace, feature, number = '01') {
  const directory = join(workspace, '.scratch', feature)
  await mkdir(join(directory, 'issues'), { recursive: true })
  const spec = join(directory, 'spec.md')
  try {
    await readFile(spec)
  } catch {
    await writeFile(spec, `# ${feature} spec\n\nBuild the widget.\n`, 'utf8')
  }
  await writeFile(join(directory, 'issues', `${number}-build-widget.md`), ticketBody(number, 'Build widget'), 'utf8')
}

async function ensureController() {
  if (controllerSessionId !== undefined) return ctx.agents.get(controllerSessionId)
  const anchorBase = await freshDir('auto-anchor')
  const anchor = await newAgent(ctx, 'auto-anchor-main', anchorBase)
  const first = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(first.ok, true, first.text)
  controllerSessionId = first.value.sessionId
  await waitIdle(ctx.agents.get(controllerSessionId))
  return ctx.agents.get(controllerSessionId)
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

async function callAuthority(agent, payload) {
  const execution = await ctx.commands.execute(
    agent,
    `/${AUTHORITY_COMMAND} ${JSON.stringify(payload)}`,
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

async function grantRecords(workspace, feature) {
  const state = await readJson('run-grants.json', { grants: {} })
  return Object.values(state.grants).filter(grant => grant.workspace === workspace && grant.feature === feature)
}

async function waitForRun(workspace, feature, status, label = `${feature} run ${status}`) {
  let last
  await waitUntil(async () => {
    last = await runRecord(workspace, feature)
    return last?.status === status
  }, label)
  return last
}

/** One `options.messages` entry rendered as text. */
function oneMessageText(message) {
  if (typeof message?.content === 'string') return message.content
  if (!Array.isArray(message?.content)) return ''
  return message.content.filter(block => block?.type === 'text').map(block => block.text).join('')
}

/**
 * The compact Host schedule card from the model context, if this turn carries
 * one. The wake is now a non-user Host notification card whose body is one
 * JSON object, so the card is parsed from its content rather than from old
 * protocol lines.
 */
function autoCardFrom(options) {
  const messages = options.messages ?? []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    const text = oneMessageText(message)
    if (!text.startsWith('{') || !text.includes(AUTO_KIND)) continue
    let card
    try {
      card = JSON.parse(text)
    } catch {
      continue
    }
    if (card !== null && typeof card === 'object' && card.k === AUTO_KIND) return { card, message, text }
  }
  return undefined
}

/** The candidate pairs a schedule card names, in the shape the tests assert. */
function autoPairsFromCard(card) {
  return (card.a?.ws ?? []).map(row => ({ workspace: row.w, feature: row.f, ready: [...(row.r ?? [])] }))
}

/** The state version and read time a schedule card carries. */
function autoStateFromCard(card) {
  return { version: card.ver, capturedAt: card.at }
}

function errorCode(result) {
  return result.result.error?.info?.code
    ?? /\[([a-z-]+)\]\s*$/u.exec(result.text)?.[1]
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
        const orchestratorCards = notificationCardsOf(options)
          .filter(card => card.k.startsWith('orchestrator-'))
        if (orchestratorCards.length > 0 || messageText(options).includes('Superagent Run Orchestrator')) {
          // A fixed orchestrator Session keeps its whole history across runs
          // and Host restarts. The latest user card is this turn's trigger and
          // the latest card naming a grant is the grant this turn works under.
          // DSH may append instruction/reminder user messages after the
          // activation prompt; the turn's trigger is the latest notification
          // card anywhere in the user messages, not necessarily the last one.
          const trigger = notificationCardsOf(options).at(-1)
          const grantId = latestNotificationGrantId(options)
            ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
          if (grantId === undefined) {
            assert.equal(trigger?.k, 'orchestrator-standby',
              'the orchestrator is asked to stand by before any grant exists')
            yield* emitText('standing by for a run grant')
            return
          }
          // The Host will not complete the delegated run until the overall
          // review is recorded; answer its review card with one pass review.
          if (trigger?.k === 'orchestrator-review') {
            if (!reviewedGrants.has(grantId)) {
              reviewedGrants.add(grantId)
              const feature = trigger.a?.f
                ?? /Superagent feature "([^"]+)"/u.exec(messageText(options))?.[1]
              assert.ok(feature, 'the orchestrator notification names the feature')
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
          // Wakes from an earlier run stay in the kept history: only the ones
          // naming this turn's grant count for the continued orchestrator.
          const wakes = integrationWakeMessagesOf(options)
            .filter(message => integrationWakeGrantId(message) === grantId)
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
        const wake = autoCardFrom(options)
        if (wake !== undefined) {
          const { card, message, text } = wake
          const pairs = autoPairsFromCard(card)
          state.prompts += 1
          state.wakeStates?.push({
            pairs,
            state: autoStateFromCard(card),
            text,
            card,
            source: message.source,
          })
          const pending = pairs.find(pair => !state.autoDelegated.has(`${pair.workspace}\u0000${pair.feature}`)
            && !(state.suppressAutoDelegation?.has(`${pair.workspace}\u0000${pair.feature}`) ?? false))
          if (pending !== undefined) {
            state.autoDelegated.add(`${pending.workspace}\u0000${pending.feature}`)
            yield* emitToolCall(PORTFOLIO_TOOL, {
              action: 'delegate',
              workspace: pending.workspace,
              feature: pending.feature,
              plan: pending.ready.map(id => runPlan(pending.feature, id.split('/').pop() ?? '01')),
            })
            return
          }
          yield* emitText('auto schedule complete')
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
  await targetCtx.plugin(pluginModule, pluginModule.Config({
    worker: { maxConcurrent: 1, globalMaxConcurrent: 1 },
  }))
}

before(async () => {
  host = await openRealHost({ extraPatch: MAX_DEPTH_PATCH })
  ctx = host.ctx
  await mountPlugin(ctx, host)
  await installScriptedAdapter(ctx, host, autoState, workerBehaviors)
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

test('granting the run authority automatically starts an in-scope ready feature and never starts out-of-scope work', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('auto-scope')
  const other = await createBoundWorkspace('auto-scope-other')
  await seedReadyFeature(target.workspace, 'auto-alpha')
  await seedReadyFeature(target.workspace, 'auto-beta')
  await seedReadyFeature(other.workspace, 'auto-gamma')

  // The human-only command grants the scope; no per-run command is issued.
  const granted = await callAuthority(target.agent, {
    action: 'grant',
    scope: { kind: 'selected', items: [{ workspace: target.workspace, feature: 'auto-alpha' }] },
  })
  assert.equal(granted.ok, true, granted.text)

  const completed = await waitForRun(
    target.workspace,
    'auto-alpha',
    'completed',
    'the auto-scheduled in-scope run to complete',
  )
  assert.ok(completed.grantId)
  let grants = await grantRecords(target.workspace, 'auto-alpha')
  assert.equal(grants.length, 1, 'the auto start issued exactly one grant')
  assert.equal(grants[0].authorizedBy, controllerSessionId)
  await waitUntil(
    async () => (await grantRecords(target.workspace, 'auto-alpha'))[0]?.status === 'revoked',
    'the terminal auto run to revoke its own grant',
  )
  grants = await grantRecords(target.workspace, 'auto-alpha')
  assert.equal(grants.length, 1, 'the terminal run did not issue another grant')

  // Out-of-scope ready features never received a grant or a run.
  assert.equal(await runRecord(target.workspace, 'auto-beta'), undefined)
  assert.deepEqual(await grantRecords(target.workspace, 'auto-beta'), [])
  assert.equal(await runRecord(other.workspace, 'auto-gamma'), undefined)
  assert.deepEqual(await grantRecords(other.workspace, 'auto-gamma'), [])
  assert.equal(autoState.autoDelegated.has(`${target.workspace}\u0000auto-beta`), false)
  assert.equal(autoState.autoDelegated.has(`${other.workspace}\u0000auto-gamma`), false)

  // The controller was woken by the Host, not by a human /workspace-dispatch.
  assert.ok(autoState.prompts > 0)
  assert.ok(controller)
})

test('a review-only feature with no pending Task is auto-scheduled and its reviewed Task is integrated', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('auto-review-only')
  const feature = 'auto-review-only'
  await seedReadyFeature(target.workspace, feature)
  const ticketPath = join(target.workspace, '.scratch', feature, 'issues', '01-build-widget.md')
  const requirement = join(target.workspace, 'repo-a')
  const headBefore = runGit(['rev-parse', 'HEAD'], requirement).trim()

  // A real Worker produces the reviewed ticket with valid evidence; the
  // feature then has no pending Task at all.
  await enableTestOrchestratorRole(target.agent)
  const created = await callTool(ctx, target.agent, TASK_TOOL, {
    action: 'create_worktree',
    feature,
    task: `${feature}/01`,
    repos: ['repo-a'],
  })
  assert.equal(created.isError, false, created.text)
  let workerStarts = 0
  workerBehaviors[`${feature}/01`] = { onStart() { workerStarts += 1 } }
  const dispatched = await callTool(ctx, target.agent, WORKER_TOOL, {
    feature,
    ...runPlan(feature, '01'),
  })
  assert.equal(dispatched.isError, false, dispatched.text)
  assert.equal(dispatched.result.value.outcome, 'done')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* review$/m)
  assert.equal(workerStarts, 1)

  const baseline = autoState.wakeStates.length
  const granted = await callAuthority(target.agent, {
    action: 'grant',
    scope: { kind: 'selected', items: [{ workspace: target.workspace, feature }] },
  })
  assert.equal(granted.ok, true, granted.text)
  try {
    // The Host wake names the pair and says it is waiting for integration even
    // though its ready Task list is empty.
    await waitUntil(
      () => autoState.wakeStates.slice(baseline).some(entry => entry.pairs.some(
        pair => pair.workspace === target.workspace && pair.feature === feature,
      )),
      'the auto-schedule wake for the review-only feature',
    )
    const entry = autoState.wakeStates.slice(baseline).find(candidate => candidate.pairs.some(
      pair => pair.workspace === target.workspace && pair.feature === feature,
    ))
    assert.ok(entry)
    assert.deepEqual(entry.pairs, [{ workspace: target.workspace, feature, ready: [] }],
      'the card action fields keep the pending-only ready list')
    assert.equal(entry.source?.kind, SESSION_NOTIFICATION_SOURCE_KIND,
      'the wake is a non-user Host notification card, not a plain user message')
    assert.equal(entry.source?.notification, AUTO_KIND)
    assert.deepEqual(entry.card.a.ws, [{
      w: target.workspace,
      f: feature,
      r: [],
      i: [`${feature}/01`],
    }], 'the card names the reviewed Task awaiting integration')
    assert.match(entry.card.p, /awaiting integration \(review\)/u,
      'the wake explains that this run is for integration, not a new Worker')
    assert.equal(entry.text.includes('SUPERAGENT_AUTO_SCHEDULE_PAIRS'), false,
      'the old protocol pair line is gone')

    // The controller delegated it with an empty plan and the run integrated the
    // reviewed Task without dispatching another Worker.
    const completed = await waitForRun(target.workspace, feature, 'completed',
      'the auto-scheduled review-only run to complete')
    assert.ok(completed.grantId)
    const ticket = await readFile(ticketPath, 'utf8')
    assert.match(ticket, /^\*\*Execution:\*\* done$/m)
    assert.match(ticket, /integration:/u)
    assert.equal(workerStarts, 1, 'no Worker was dispatched again for the integration run')
    assert.notEqual(runGit(['rev-parse', 'HEAD'], requirement).trim(), headBefore,
      'the reviewed Task was merged into the requirement worktree')
    assert.equal(await readFile(join(requirement, 'src', 'task-01.ts'), 'utf8'),
      `task ${feature}/01 repo-a\n`)
    assert.ok(controller)
  } finally {
    await callAuthority(target.agent, { action: 'revoke' })
  }
})

test('the auto-schedule wake carries a comparable state version and the time the values were read', async () => {
  await ensureController()
  const target = await createBoundWorkspace('auto-state')
  const feature = 'auto-state'
  await seedReadyFeature(target.workspace, feature)
  const key = `${target.workspace}\u0000${feature}`
  autoState.suppressAutoDelegation.add(key)
  const baseline = autoState.wakeStates.length
  try {
    const granted = await callAuthority(target.agent, {
      action: 'grant',
      scope: { kind: 'selected', items: [{ workspace: target.workspace, feature }] },
    })
    assert.equal(granted.ok, true, granted.text)
    const namesFeature = entry => entry.pairs.some(
      pair => pair.workspace === target.workspace && pair.feature === feature,
    )
    await waitUntil(
      () => autoState.wakeStates.slice(baseline).some(namesFeature),
      'the auto-schedule wake with its state line',
    )
    const entry = autoState.wakeStates.slice(baseline).find(namesFeature)
    assert.ok(entry, 'the Host wake for the granted feature was observed')
    assert.deepEqual(entry.pairs, [
      { workspace: target.workspace, feature, ready: [`${feature}/01`] },
    ])
    const state = entry.state
    assert.ok(state, 'the auto-schedule wake card carries the state version')
    const { portfolioAutoScheduleStateVersion } = await import(
      pathToFileURL(join(host.workspace, 'lib', 'portfolio-auto-schedule.js')).href
    )
    assert.match(state.version, /^[0-9a-f]{64}$/u)
    assert.equal(
      state.version,
      portfolioAutoScheduleStateVersion(entry.pairs),
      'the version recomputes from the pairs snapshot the card names',
    )
    assert.ok(Number.isFinite(Date.parse(state.capturedAt)), 'the card `at` names when the values were read')

    // The delivered Host notification card: a non-user source, one compact
    // JSON line as the model-facing body, a bounded preview/chars and a read
    // pointer to an existing Host tool. The old prose payload is gone.
    assert.equal(entry.source?.kind, SESSION_NOTIFICATION_SOURCE_KIND)
    assert.equal(entry.source?.form, 'notice')
    assert.equal(entry.source?.notification, AUTO_KIND)
    assert.equal(entry.source?.version, state.version)
    assert.equal(entry.card.v, 1)
    assert.equal(entry.card.k, AUTO_KIND)
    assert.equal(entry.card.f, '*')
    assert.deepEqual(entry.card.r, { t: 'superagent_portfolio', a: 'status' })
    assert.ok(entry.card.c >= entry.card.p.length)
    assert.ok(entry.card.n.includes('delegate'), 'the card states the next step')
    assert.equal(entry.text.split('\n').length, 1, 'the model-facing body is one compact JSON line')
    assert.equal(entry.text.includes('SUPERAGENT_AUTO_SCHEDULE_STATE'), false, 'the old state line is gone')
    assert.ok(entry.text.length < 1_800, `the card stays compact (${entry.text.length} characters)`)
  } finally {
    await callAuthority(target.agent, { action: 'revoke' })
    autoState.suppressAutoDelegation.delete(key)
  }
})

test('a stale ready snapshot (only 14, then 13 turns pending) is refused before any grant and delegate succeeds after re-reading the current frontier', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('auto-stale-plan')
  const feature = 'auto-stale-plan'
  const directory = join(target.workspace, '.scratch', feature)
  await mkdir(join(directory, 'issues'), { recursive: true })
  await writeFile(join(directory, 'spec.md'), `# ${feature} spec\n\nBuild the widget.\n`, 'utf8')
  // 14 is ready when the wake snapshot is taken; 13 is still a draft and only
  // turns pending after that snapshot.
  await writeFile(join(directory, 'issues', '14-build-widget.md'), ticketBody('14', 'Build widget'), 'utf8')
  await writeFile(
    join(directory, 'issues', '13-build-widget.md'),
    ticketBody('13', 'Build widget again').replace('\n**Execution:** pending\n', '\n'),
    'utf8',
  )

  const key = `${target.workspace}\u0000${feature}`
  autoState.suppressAutoDelegation.add(key)
  const wakeBaseline = autoState.wakeStates.length
  try {
    const granted = await callAuthority(target.agent, {
      action: 'grant',
      scope: { kind: 'selected', items: [{ workspace: target.workspace, feature }] },
    })
    assert.equal(granted.ok, true, granted.text)
    const namesFeature = entry => entry.pairs.some(
      pair => pair.workspace === target.workspace && pair.feature === feature,
    )
    await waitUntil(
      () => autoState.wakeStates.slice(wakeBaseline).some(namesFeature),
      'the auto-schedule wake for the initial ready snapshot',
    )
    const snapshot = autoState.wakeStates.slice(wakeBaseline).find(namesFeature)
    assert.ok(snapshot, 'the Host wake for the granted feature was observed')
    assert.deepEqual(snapshot.pairs, [
      { workspace: target.workspace, feature, ready: [`${feature}/14`] },
    ], 'the wake snapshot saw only 14 because 13 was still a draft')

    // 13 becomes pending AFTER the snapshot (draft -> pending).
    const finalised = await callTool(ctx, target.agent, 'superagent_task', {
      action: 'set_execution',
      feature,
      task: `${feature}/13`,
      state: 'pending',
    })
    assert.equal(finalised.isError, false, finalised.text)
    assert.equal(finalised.result.value.task.ready, true)
    await waitIdle(controller)

    // Reading status now names the CURRENT plan frontier, not the wake snapshot.
    const status = await callTool(ctx, controller, PORTFOLIO_TOOL, {
      action: 'status',
      workspace: target.workspace,
      feature,
    })
    assert.equal(status.isError, false, status.text)
    const row = status.result.value.runs.find(candidate => candidate.feature === feature)
    assert.ok(row, 'status has a row for the feature')
    assert.deepEqual(
      [...row.planRequired].sort(),
      [`${feature}/13`, `${feature}/14`],
      'status.planRequired is the current frontier every delegate plan must cover',
    )
    assert.deepEqual([...row.ready].sort(), [`${feature}/13`, `${feature}/14`])

    // A plan built from the stale snapshot (only 14) is refused BEFORE any
    // grant/run/orchestrator-failure is recorded.
    const stale = await callTool(ctx, controller, PORTFOLIO_TOOL, {
      action: 'delegate',
      workspace: target.workspace,
      feature,
      plan: [runPlan(feature, '14')],
    })
    assert.equal(stale.isError, true, 'the stale plan is refused')
    assert.equal(errorCode(stale), 'plan-stale')
    assert.match(stale.text, /current readiness frontier/u)
    assert.match(stale.text, new RegExp(`${feature}/13`, 'u'))
    assert.match(stale.text, /No run grant was issued/u)
    assert.deepEqual(await grantRecords(target.workspace, feature), [], 'the stale plan issued no grant')
    assert.equal(await runRecord(target.workspace, feature), undefined, 'the stale plan started no run')
    const failures = await readJson('orchestrator-failures.json', { version: 1, failures: {} })
    assert.equal(
      Object.values(failures.failures ?? {}).some(candidate => candidate?.feature === feature),
      false,
      'no run-start-failed row was recorded for the stale plan',
    )

    // Re-reading status (the CURRENT frontier) and delegating again with the
    // completed plan succeeds: the run auto-completes both Tasks.
    await waitIdle(controller)
    const delegated = await callTool(ctx, controller, PORTFOLIO_TOOL, {
      action: 'delegate',
      workspace: target.workspace,
      feature,
      plan: [runPlan(feature, '13'), runPlan(feature, '14')],
    })
    assert.equal(delegated.isError, false, delegated.text)
    assert.ok(delegated.result.value.grantId)
    const completed = await waitForRun(
      target.workspace,
      feature,
      'completed',
      'the refreshed delegate to auto-complete both pending Tasks',
    )
    assert.deepEqual(
      [...(completed.progress?.completedTaskIds ?? [])].sort(),
      [`${feature}/13`, `${feature}/14`],
      'the refreshed delegate auto-completed both pending Tasks',
    )
    assert.deepEqual(
      (completed.plan ?? []).map(entry => entry.task).sort(),
      [`${feature}/13`, `${feature}/14`],
      'the run was fixed to the plan rebuilt from the current frontier',
    )
    assert.equal(
      (await grantRecords(target.workspace, feature)).length,
      1,
      'only the refreshed delegate issued a grant',
    )
  } finally {
    await callAuthority(target.agent, { action: 'revoke' })
    autoState.suppressAutoDelegation.delete(key)
  }
})

test('a feature whose run is already active is never started a second time', async () => {
  await ensureController()
  const target = await createBoundWorkspace('auto-duplicate')
  await seedReadyFeature(target.workspace, 'auto-solo')
  const gate = deferred()
  workerBehaviors['auto-solo/01'] = { gates: [gate.promise] }

  await grantAuthority({
    kind: 'selected',
    items: [{ workspace: target.workspace, feature: 'auto-solo' }],
  })
  const started = await waitForRun(target.workspace, 'auto-solo', 'running', 'the gated auto run to start')
  const firstGrantId = started.grantId
  assert.ok(firstGrantId)
  assert.equal((await grantRecords(target.workspace, 'auto-solo')).length, 1)

  // Several scheduler sweeps happen while the run is active; none creates a
  // second grant or run record for the same feature.
  await sleep(1200)
  const stillOne = await grantRecords(target.workspace, 'auto-solo')
  assert.equal(stillOne.length, 1, 'the active feature never got a second grant')
  assert.equal(stillOne[0].id, firstGrantId)
  assert.equal((await runRecord(target.workspace, 'auto-solo')).grantId, firstGrantId)

  gate.resolve()
  await waitForRun(target.workspace, 'auto-solo', 'completed', 'the gated auto run to complete')
})

test('revoking the authority stops new automatic starts while the running run finishes', async () => {
  await ensureController()
  const target = await createBoundWorkspace('auto-revoke')
  await seedReadyFeature(target.workspace, 'auto-rev-run')
  const gate = deferred()
  workerBehaviors['auto-rev-run/01'] = { gates: [gate.promise] }

  await grantAuthority({
    kind: 'selected',
    items: [
      { workspace: target.workspace, feature: 'auto-rev-run' },
      { workspace: target.workspace, feature: 'auto-rev-next' },
    ],
  })
  await waitForRun(target.workspace, 'auto-rev-run', 'running', 'the in-flight auto run to start')

  const revoked = await callAuthority(target.agent, { action: 'revoke' })
  assert.equal(revoked.ok, true, revoked.text)
  assert.equal(revoked.value.status, 'revoked')

  // A new ready feature appears after the revoke; automatic scheduling is off,
  // so it never gets a run or a grant.
  await seedReadyFeature(target.workspace, 'auto-rev-next')
  await sleep(1200)
  assert.equal(await runRecord(target.workspace, 'auto-rev-next'), undefined)
  assert.deepEqual(await grantRecords(target.workspace, 'auto-rev-next'), [])

  // The run already in flight keeps its grant and completes normally.
  const inFlight = await runRecord(target.workspace, 'auto-rev-run')
  assert.notEqual(inFlight.status, 'stopped', 'the revoke did not stop the in-flight run')
  const grants = await grantRecords(target.workspace, 'auto-rev-run')
  assert.equal(grants.length, 1)
  assert.equal(grants[0].status, 'started', 'the started grant survives the revoke')
  gate.resolve()
  await waitForRun(target.workspace, 'auto-rev-run', 'completed', 'the in-flight run to finish after revoke')
})

test('the global and per-run Worker caps still hold across automatically started runs', async () => {
  await ensureController()
  const target = await createBoundWorkspace('auto-cap')
  await seedReadyFeature(target.workspace, 'auto-cap-a', '01')
  await seedReadyFeature(target.workspace, 'auto-cap-b', '02')
  for (const taskId of ['auto-cap-a/01', 'auto-cap-b/02']) {
    workerBehaviors[taskId] = {
      onStart: () => {
        autoState.activeWorkers += 1
        autoState.maxActiveWorkers = Math.max(autoState.maxActiveWorkers, autoState.activeWorkers)
      },
      onEnd: () => {
        autoState.activeWorkers -= 1
      },
    }
  }

  await grantAuthority({
    kind: 'selected',
    items: [
      { workspace: target.workspace, feature: 'auto-cap-a' },
      { workspace: target.workspace, feature: 'auto-cap-b' },
    ],
  })
  const first = await waitForRun(target.workspace, 'auto-cap-a', 'completed', 'auto-cap-a to complete')
  let second
  try {
    second = await waitForRun(target.workspace, 'auto-cap-b', 'completed', 'auto-cap-b to complete')
  } catch (error) {
    const diagnostics = {
      runs: await readJson('runs.json', { runs: {} }),
      grants: await readJson('run-grants.json', { grants: {} }),
      failures: await readJson('orchestrator-failures.json', {}),
    }
    throw new Error(`${error.message}\n${JSON.stringify(diagnostics, null, 2)}`)
  }
  assert.equal(first.maxConcurrent, 1, 'the per-run worker.maxConcurrent=1 is recorded on the run')
  assert.equal(second.maxConcurrent, 1)
  assert.equal(autoState.maxActiveWorkers, 1, 'worker.globalMaxConcurrent=1 was never bypassed')
  assert.equal(autoState.activeWorkers, 0)
})

test('selected Workspace roots are canonicalized at grant time so a trailing slash, symlink, or relative root auto-starts', async () => {
  await ensureController()
  const target = await createBoundWorkspace('auto-canonical-root')
  const aliasBase = await mkdtemp(join(host.home, 'auto-canonical-alias-'))
  const alias = join(aliasBase, 'workspace-link')
  await symlink(target.workspace, alias)

  const variants = [
    { label: 'trailing slash', feature: 'auto-canon-slash', root: `${target.workspace}/` },
    { label: 'symlink', feature: 'auto-canon-symlink', root: alias },
    { label: 'relative path', feature: 'auto-canon-relative', root: relative(process.cwd(), target.workspace) },
  ]
  for (const variant of variants) {
    await seedReadyFeature(target.workspace, variant.feature)
    const granted = await callAuthority(target.agent, {
      action: 'grant',
      scope: { kind: 'selected', items: [{ workspace: variant.root, feature: variant.feature }] },
    })
    assert.equal(granted.ok, true, `${variant.label}: ${granted.text}`)
    assert.deepEqual(
      granted.value.authority.scope,
      { kind: 'selected', items: [{ workspace: target.workspace, feature: variant.feature }] },
      `${variant.label} is stored as the canonical Workspace root at grant time`,
    )
    const stored = JSON.parse(await readFile(
      join(host.home, 'data', STATE_DIR, 'portfolio-run-authority.json'),
      'utf8',
    ))
    assert.deepEqual(
      stored.authority.scope.items,
      [{ workspace: target.workspace, feature: variant.feature }],
      `${variant.label} is persisted canonically`,
    )
    const completed = await waitForRun(
      target.workspace,
      variant.feature,
      'completed',
      `the ${variant.label} grant to auto-start and complete without workspace-not-found`,
    )
    assert.ok(completed.grantId)
    assert.equal((await grantRecords(target.workspace, variant.feature)).length, 1)
  }

  // An unknown root is refused by the same command and leaves the record untouched.
  const unknownRoot = join(aliasBase, 'not-a-workspace')
  await mkdir(unknownRoot)
  const before = await readFile(join(host.home, 'data', STATE_DIR, 'portfolio-run-authority.json'), 'utf8')
  const refused = await callAuthority(target.agent, {
    action: 'grant',
    scope: { kind: 'selected', items: [{ workspace: unknownRoot, feature: 'auto-canon-relative' }] },
  })
  assert.equal(refused.ok, false, 'an unknown Workspace root is not granted')
  assert.match(refused.text, /not a Superagent Workspace known/u)
  assert.equal(
    await readFile(join(host.home, 'data', STATE_DIR, 'portfolio-run-authority.json'), 'utf8'),
    before,
    'the refused unknown root never replaced the stored authority record',
  )
})

test('the authority and automatic scheduling resume after a Host restart without duplicating a run', async () => {
  const firstHost = await openRealHost({ keepHome: true, extraPatch: MAX_DEPTH_PATCH })
  let firstSessionId
  let workspace
  let firstGrantId
  let firstOrchestrator
  let fixedSpawnedAt
  try {
    const firstCtx = firstHost.ctx
    await mountPlugin(firstCtx, firstHost)
    const firstState = {
      startedGrants: new Set(),
      handledWakes: new Map(),
      autoDelegated: new Set(),
      activeWorkers: 0,
      maxActiveWorkers: 0,
      prompts: 0,
      wakeStates: [],
    }
    const firstAdapter = await installScriptedAdapter(firstCtx, firstHost, firstState, {})
    try {
      const anchorBase = await mkdtemp(join(firstHost.home, 'restart-auto-anchor-'))
      const anchor = await firstCtx.agents.create({
        sessionId: 'restart-auto-anchor',
        meta: { cwd: anchorBase },
        agentOptions: { provider: 'harness-fake', model: 'fake-model' },
      })
      try {
        const ensured = await callPanel(firstCtx, anchor.agent, { action: 'controller-session' })
        assert.equal(ensured.ok, true, ensured.text)
        firstSessionId = ensured.value.sessionId
        await waitIdle(firstCtx.agents.get(firstSessionId))

        const base = await mkdtemp(join(firstHost.home, 'restart-auto-workspace-'))
        workspace = join(base, 'workspace')
        await createWorkbenchWorkspace(workspace, {
          title: 'restart auto workbench',
          repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/restart-auto' }],
        })
        const { realpath } = await import('node:fs/promises')
        workspace = await realpath(workspace)
        const mainHandle = await firstCtx.agents.create({
          sessionId: 'restart-auto-main',
          meta: { cwd: base },
          agentOptions: { provider: 'harness-fake', model: 'fake-model' },
        })
        try {
          const entered = await callTool(firstCtx, mainHandle.agent, WORKSPACE_TOOL, {
            action: 'enter',
            path: workspace,
          })
          assert.equal(entered.isError, false, entered.text)
          const directory = join(workspace, '.scratch', 'resume-auto')
          await mkdir(join(directory, 'issues'), { recursive: true })
          await writeFile(join(directory, 'spec.md'), '# resume-auto spec\n\nResume after restart.\n', 'utf8')
          await writeFile(join(directory, 'issues', '01-build-widget.md'), ticketBody('01', 'Build widget'), 'utf8')

          const { PortfolioRunAuthorityStore, grantPortfolioRunAuthority } = await import(
            pathToFileURL(join(firstHost.workspace, 'lib', 'portfolio-run-authority.js')).href
          )
          await new PortfolioRunAuthorityStore().run(async (state) => (
            grantPortfolioRunAuthority(state, {
              scope: { kind: 'selected', items: [{ workspace, feature: 'resume-auto' }] },
              grantedBy: 'human:owner',
            })
          ))

          let firstRun
          await waitUntil(async () => {
            const raw = await readFile(join(firstHost.home, 'data', STATE_DIR, 'runs.json'), 'utf8')
              .then(JSON.parse)
              .catch(() => undefined)
            firstRun = raw?.runs?.[`${workspace}\u0000resume-auto`]
            return firstRun?.status === 'completed'
          }, 'the first auto run to complete before the restart')
          firstGrantId = firstRun.grantId
          firstOrchestrator = firstRun.owner
          const firstFixed = JSON.parse(await readFile(
            join(firstHost.home, 'data', STATE_DIR, 'fixed-orchestrators.json'),
            'utf8',
          )).orchestrators[`${workspace}\u0000resume-auto`]
          assert.equal(firstFixed.sessionId, firstOrchestrator,
            'the first run is owned by the feature fixed orchestrator Session')
          fixedSpawnedAt = firstFixed.spawnedAt
          assert.ok(fixedSpawnedAt, 'the first delegate materialised the fixed orchestrator')
          await firstCtx.sessionPersistence.flush()
        } finally {
          await mainHandle.dispose()
        }
      } finally {
        await anchor.dispose()
      }
    } finally {
      firstAdapter()
    }
  } finally {
    await firstHost.close()
  }

  const secondHost = await openRealHost({ home: firstHost.home, extraPatch: MAX_DEPTH_PATCH })
  let secondCtx
  try {
    secondCtx = secondHost.ctx
    await mountPlugin(secondCtx, secondHost)
    const secondState = {
      startedGrants: new Set(),
      handledWakes: new Map(),
      autoDelegated: new Set(),
      activeWorkers: 0,
      maxActiveWorkers: 0,
      prompts: 0,
      wakeStates: [],
    }
    await installScriptedAdapter(secondCtx, secondHost, secondState, {})

    // Before any new ready work exists the resumed authority schedules nothing
    // and the completed run is not duplicated.
    await sleep(1200)
    const beforeState = JSON.parse(
      await readFile(join(secondHost.home, 'data', STATE_DIR, 'run-grants.json'), 'utf8'),
    )
    const beforeGrants = Object.values(beforeState.grants)
      .filter(grant => grant.workspace === workspace && grant.feature === 'resume-auto')
    assert.equal(beforeGrants.length, 1, 'the restart did not issue a duplicate grant')
    assert.equal(beforeGrants[0].id, firstGrantId)

    // Service the restarted controller Session and confirm the authority is
    // still active and readable.
    const anchorBase = await mkdtemp(join(secondHost.home, 'restart-auto-anchor-second-'))
    const anchor = await secondCtx.agents.create({
      sessionId: 'restart-auto-anchor-second',
      meta: { cwd: anchorBase },
      agentOptions: { provider: 'harness-fake', model: 'fake-model' },
    })
    try {
      const ensured = await callPanel(secondCtx, anchor.agent, { action: 'controller-session' })
      assert.equal(ensured.ok, true, ensured.text)
      assert.equal(ensured.value.sessionId, firstSessionId, 'the same controller Session resumes')
      const resumed = await secondCtx.agents.resume({
        resumeSessionId: firstSessionId,
        agentOptions: { provider: 'harness-fake', model: 'fake-model' },
      })
      try {
        const status = await callTool(secondCtx, resumed.agent, PORTFOLIO_TOOL, { action: 'authority_status' })
        assert.equal(status.isError, false, status.text)
        assert.equal(status.result.value.authority.status, 'active')
      } finally {
        await resumed.dispose()
      }

      // A newly ready Task in the same feature makes scheduling resume.
      const directory = join(workspace, '.scratch', 'resume-auto', 'issues')
      await writeFile(join(directory, '02-build-widget.md'), ticketBody('02', 'Build widget again'), 'utf8')
      let secondRun
      await waitUntil(async () => {
        const state = JSON.parse(
          await readFile(join(secondHost.home, 'data', STATE_DIR, 'runs.json'), 'utf8'),
        )
        const record = state.runs[`${workspace}\u0000resume-auto`]
        secondRun = record
        return record?.status === 'completed' && record.grantId !== firstGrantId
      }, 'the resumed scheduling to start and finish the newly ready Task')
      assert.ok(secondRun?.grantId)
      assert.equal(secondRun.owner, firstOrchestrator,
        'the restarted Host reuses the same fixed orchestrator Session for the new run')
      assert.match(
        await readFile(join(workspace, '.scratch', 'resume-auto', 'issues', '02-build-widget.md'), 'utf8'),
        /^\*\*Execution:\*\* done$/m,
        'the resumed run integrated the newly ready Task',
      )

      let secondGrant
      await waitUntil(async () => {
        const state = JSON.parse(
          await readFile(join(secondHost.home, 'data', STATE_DIR, 'run-grants.json'), 'utf8'),
        )
        secondGrant = state.grants[secondRun.grantId]
        return secondGrant?.status === 'revoked'
      }, 'the resumed run grant to be revoked at its terminal run')
      assert.equal(secondGrant.orchestrator, firstOrchestrator,
        'the new grant points at the same fixed orchestrator Session')

      const grantsState = JSON.parse(
        await readFile(join(secondHost.home, 'data', STATE_DIR, 'run-grants.json'), 'utf8'),
      )
      const grants = Object.values(grantsState.grants)
        .filter(grant => grant.workspace === workspace && grant.feature === 'resume-auto')
      assert.equal(grants.length, 2, 'exactly one new run started after the restart')
      assert.equal(new Set(grants.map(grant => grant.id)).size, 2,
        'one run, one grant: the restart issued no duplicate grant')
      assert.equal(grants.filter(grant => grant.id === firstGrantId).length, 1)
      assert.equal(grants.filter(grant => grant.orchestrator === firstOrchestrator).length, 2,
        'both runs are bound to the one fixed orchestrator Session')

      const fixedAfter = JSON.parse(await readFile(
        join(secondHost.home, 'data', STATE_DIR, 'fixed-orchestrators.json'),
        'utf8',
      )).orchestrators[`${workspace}\u0000resume-auto`]
      assert.equal(fixedAfter.sessionId, firstOrchestrator,
        'the restarted Host kept the feature fixed orchestrator Session id')
      assert.equal(fixedAfter.spawnedAt, fixedSpawnedAt,
        'the restarted Host continued the fixed Session instead of spawning a second orchestrator')
      const orchestrators = (await secondCtx.subagents.listDescendants(firstSessionId))
        .filter(row => row.kind === 'child' && row.depth === 1)
      assert.equal(orchestrators.length, 1,
        `the controller catalog has one orchestrator Session: ${orchestrators.map(row => row.name).join(', ')}`)
      assert.equal(orchestrators[0].id, firstOrchestrator)
    } finally {
      await anchor.dispose()
    }
  } finally {
    await secondHost.close()
  }
})

test('a wake the controller does not act on is exposed as woken but not started', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('auto-noack')
  await seedReadyFeature(target.workspace, 'auto-noack')
  const key = `${target.workspace}\u0000auto-noack`
  autoState.suppressAutoDelegation.add(key)
  const wakeBaseline = autoState.prompts
  try {
    // The authority is active and the feature is ready, but this scripted
    // controller answers the Host wake with text only (no delegate call):
    // the model refused / errored without starting any work.
    const granted = await callAuthority(target.agent, {
      action: 'grant',
      scope: { kind: 'selected', items: [{ workspace: target.workspace, feature: 'auto-noack' }] },
    })
    assert.equal(granted.ok, true, granted.text)

    await waitUntil(() => autoState.prompts > wakeBaseline, 'the non-delegating auto-schedule wake')
    // Let the controller finish its turn and let a sweep pass
    // with the authority and the candidate set unchanged.
    await sleep(1200)

    const wakeCount = autoState.prompts - wakeBaseline
    assert.equal(wakeCount, 1, 'before any retry window the same candidate signature is woken once')
    assert.equal(await runRecord(target.workspace, 'auto-noack'), undefined, 'the unanswered wake started no run')
    assert.deepEqual(await grantRecords(target.workspace, 'auto-noack'), [], 'the unanswered wake issued no grant')

    const status = await callTool(ctx, controller, PORTFOLIO_TOOL, {
      action: 'status',
      workspace: target.workspace,
      feature: 'auto-noack',
    })
    assert.equal(status.isError, false, status.text)
    const auto = status.result.value.autoSchedule
    assert.ok(
      auto !== undefined,
      'status exposes the woken-but-not-started state instead of stalling silently; observed '
        + JSON.stringify({ wakeCount, autoSchedule: auto }),
    )
    assert.equal(auto.awaitingStart, true, 'the scan still has a candidate the controller has not started')
    assert.ok(auto.wakeAttempts >= 1, 'the exposed state counts the wake that was sent')
    assert.equal(auto.maxWakeAttempts > 1, true, 'the wake has a bounded retry budget')
    assert.equal(auto.candidates.some(candidate => candidate.feature === 'auto-noack'), true)
    assert.match(auto.message, /has not delegated/u)
    assert.match(status.text, /has not delegated/u, 'the readable status text names the pending wake')

    const authority = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'authority_status' })
    assert.equal(authority.isError, false, authority.text)
    assert.equal(authority.result.value.autoSchedule?.awaitingStart, true)
    assert.match(authority.text, /has not delegated/u)
  } finally {
    await callAuthority(target.agent, { action: 'revoke' })
    autoState.suppressAutoDelegation.delete(key)
  }
})

test('a draft-only feature is never auto-scheduled until set_execution pending finalises it', async () => {
  await ensureController()
  const target = await createBoundWorkspace('auto-draft')
  const feature = 'auto-draft'
  const directory = join(target.workspace, '.scratch', feature)
  await mkdir(join(directory, 'issues'), { recursive: true })
  await writeFile(join(directory, 'spec.md'), `# ${feature} spec

Build the widget.
`, 'utf8')
  await writeFile(
    join(directory, 'issues', '01-build-widget.md'),
    ticketBody('01', 'Build widget').replace('\n**Execution:** pending\n', '\n'),
    'utf8',
  )

  const wakeBaseline = autoState.wakeStates.length
  const granted = await callAuthority(target.agent, {
    action: 'grant',
    scope: { kind: 'selected', items: [{ workspace: target.workspace, feature }] },
  })
  assert.equal(granted.ok, true, granted.text)

  await sleep(1200)
  assert.equal(
    autoState.wakeStates.slice(wakeBaseline).some(entry => entry.pairs.some(
      pair => pair.workspace === target.workspace && pair.feature === feature,
    )),
    false,
    'a draft-only feature is never named in an auto-schedule wake',
  )
  assert.equal(await runRecord(target.workspace, feature), undefined,
    'no run was started for the draft-only feature')
  assert.deepEqual(await grantRecords(target.workspace, feature), [],
    'no run grant was issued for the draft-only feature')

  const finalised = await callTool(ctx, target.agent, 'superagent_task', {
    action: 'set_execution',
    feature,
    task: `${feature}/01`,
    state: 'pending',
  })
  assert.equal(finalised.isError, false, finalised.text)
  assert.equal(finalised.result.value.task.ready, true)

  const completed = await waitForRun(
    target.workspace,
    feature,
    'completed',
    'the finalised draft feature to auto-start and complete',
  )
  assert.ok(completed.grantId, 'the finalized ticket is auto-scheduled after set_execution pending')
})

test('a feature dependency cycle leaves one spec repair request and recovers after the spec edit', async () => {
  await ensureController()
  const target = await createBoundWorkspace('auto-feature-cycle')
  const a = 'cycle-a'
  const b = 'cycle-b'
  await seedFeatureDependency(target.workspace, a, b)
  await seedFeatureDependency(target.workspace, b, a)
  const keys = [`${target.workspace}\u0000${a}`, `${target.workspace}\u0000${b}`]
  for (const key of keys) autoState.suppressAutoDelegation.add(key)
  const wakeBaseline = autoState.wakeStates.length
  try {
    const granted = await callAuthority(target.agent, {
      action: 'grant',
      scope: {
        kind: 'selected',
        items: [
          { workspace: target.workspace, feature: a },
          { workspace: target.workspace, feature: b },
        ],
      },
    })
    assert.equal(granted.ok, true, granted.text)

    let request
    await waitUntil(async () => {
      const rows = (await repairRequestsFor(target.workspace)).filter(row => row.kind === 'spec')
      request = rows[0]
      return rows.length === 1
    }, 'the feature-cycle repair request in the real Host ledger')
    assert.ok(request)
    assert.equal(request.feature, a, 'one cycle request is anchored on its first member')
    assert.equal(request.task, a)
    assert.equal(request.kind, 'spec')
    assert.equal(request.risk, 'routine')
    assert.equal(request.status, 'open')
    assert.equal(request.requestedBy, controllerSessionId)
    assert.match(request.phenomenon, /cycle-a -> cycle-b -> cycle-a/u)
    assert.match(request.phenomenon, /Features involved: cycle-a, cycle-b\./u)
    assert.match(request.evidence, /\.scratch\/cycle-a\/spec\.md/u)
    assert.match(request.evidence, /\.scratch\/cycle-b\/spec\.md/u)
    assert.match(request.evidence, /Depends on/u)
    assert.match(request.suggestion, /Depends on/u)
    assert.doesNotMatch(request.suggestion, /Blocked by/u)

    // Neither member of the cycle was granted a run while the cycle held.
    assert.equal(await runRecord(target.workspace, a), undefined)
    assert.equal(await runRecord(target.workspace, b), undefined)
    assert.deepEqual(await grantRecords(target.workspace, a), [])
    assert.deepEqual(await grantRecords(target.workspace, b), [])

    // The Domain Lead removes the cycle from both specs: the next sweep recovers.
    await writeFile(join(target.workspace, '.scratch', a, 'spec.md'), `# ${a} spec\n\n**Depends on:** None\n`, 'utf8')
    await writeFile(join(target.workspace, '.scratch', b, 'spec.md'), `# ${b} spec\n\n**Depends on:** None\n`, 'utf8')
    await waitUntil(
      () => autoState.wakeStates.slice(wakeBaseline).some(entry => entry.pairs.some(
        pair => pair.workspace === target.workspace && (pair.feature === a || pair.feature === b),
      )),
      'the auto-schedule wake after the cycle specs were fixed',
      45000,
    )
  } finally {
    for (const key of keys) autoState.suppressAutoDelegation.delete(key)
    await callAuthority(target.agent, { action: 'revoke' })
  }
})

test('an unresolved feature dependency leaves one spec repair request naming the missing feature and recovers after the spec edit', async () => {
  await ensureController()
  const target = await createBoundWorkspace('auto-feature-missing')
  const feature = 'depends-missing'
  const missing = 'no-such-feature'
  await seedFeatureDependency(target.workspace, feature, missing)
  const key = `${target.workspace}\u0000${feature}`
  autoState.suppressAutoDelegation.add(key)
  const wakeBaseline = autoState.wakeStates.length
  try {
    const granted = await callAuthority(target.agent, {
      action: 'grant',
      scope: { kind: 'selected', items: [{ workspace: target.workspace, feature }] },
    })
    assert.equal(granted.ok, true, granted.text)

    let request
    await waitUntil(async () => {
      const rows = (await repairRequestsFor(target.workspace)).filter(row => row.kind === 'spec')
      request = rows[0]
      return rows.length === 1
    }, 'the unresolved-dependency repair request in the real Host ledger')
    assert.ok(request)
    assert.equal(request.feature, feature)
    assert.equal(request.task, feature)
    assert.equal(request.kind, 'spec')
    assert.equal(request.risk, 'routine')
    assert.equal(request.status, 'open')
    assert.equal(request.requestedBy, controllerSessionId)
    assert.match(request.phenomenon, /Missing feature: no-such-feature\./u)
    assert.match(request.phenomenon, /Features involved: depends-missing, no-such-feature\./u)
    assert.match(request.evidence, /\.scratch\/depends-missing\/spec\.md/u)
    assert.match(request.evidence, /\.scratch\/no-such-feature/u)
    assert.match(request.evidence, /Depends on/u)
    assert.match(request.suggestion, /Depends on/u)
    assert.doesNotMatch(request.suggestion, /Blocked by/u)

    assert.equal(await runRecord(target.workspace, feature), undefined)
    assert.deepEqual(await grantRecords(target.workspace, feature), [])

    // The Domain Lead removes the missing declaration: the next sweep recovers.
    await writeFile(
      join(target.workspace, '.scratch', feature, 'spec.md'),
      `# ${feature} spec\n\n**Depends on:** None\n`,
      'utf8',
    )
    await waitUntil(
      () => autoState.wakeStates.slice(wakeBaseline).some(entry => entry.pairs.some(
        pair => pair.workspace === target.workspace && pair.feature === feature,
      )),
      'the auto-schedule wake after the unresolved spec was fixed',
      45000,
    )
  } finally {
    autoState.suppressAutoDelegation.delete(key)
    await callAuthority(target.agent, { action: 'revoke' })
  }
})
