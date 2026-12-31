import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callPanel, callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import { emitText, emitToolCall, notificationCardOf, runPlan, ticketBody } from './helpers/workspace-run-script.mjs'

const PORTFOLIO_TOOL = 'superagent_portfolio'
const WORKSPACE_TOOL = 'superagent_workspace'
const PANEL_MARKER = 'SUPERAGENT_PANEL_RUN_REQUIREMENT '
const STATE_DIR = 'dsh-superagent-workbench'

let host
let ctx
let LlmAdapter
let controllerSessionId
let anchorAgent
const handles = []
const disposers = []

/** Controller-side script state for the panel handoff flow. */
const handoff = {
  step: 0,
  handledPanels: new Set(),
  pending: undefined,
  batchId: undefined,
  openedText: undefined,
  lastHandoffText: undefined,
  lastHandoffSource: undefined,
  prompts: 0,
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

function textOf(message) {
  if (message === undefined) return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter(block => block?.type === 'text')
    .map(block => block.text)
    .join('')
}

function toolCallId() {
  return `panel-run-${Math.random().toString(36).slice(2)}`
}

function markerOf(text) {
  const lines = text.split(/\r?\n/u)
  for (const line of lines) {
    if (!line.startsWith(PANEL_MARKER)) continue
    try {
      return JSON.parse(line.slice(PANEL_MARKER.length))
    } catch {
      return undefined
    }
  }
  return undefined
}

function findHandoffMessage(messages) {
  for (const message of messages ?? []) {
    if (message?.role !== 'user') continue
    const card = notificationCardOf(message)
    if (card?.k !== 'requirement-handoff') continue
    return {
      message,
      text: textOf(message),
      payload: { workspace: card.a.ws, workspaceTitle: card.a.wt, feature: card.a.f },
    }
  }
  return undefined
}

function createRequirementAdapter() {
  return class RequirementAdapter extends LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'session-title') {
        yield* emitText('title')
        return
      }
      const toolNames = (options.tools ?? []).map(tool => tool.name)
      if (/# Task Packet \S+ — /u.test(messageText(options))) {
        yield* emitText('worker acknowledgement')
        return
      }
      if (String(options.sessionId) !== controllerSessionId) {
        yield* emitText('orchestrator acknowledgement')
        return
      }
      const messages = options.messages ?? []
      const last = messages.at(-1)
      const lastText = textOf(last)

      if (handoff.step === 1 && last?.role === 'tool') {
        const batchId = /Authorized batch ([A-Za-z0-9-]+)/u.exec(lastText)?.[1]
        assert.ok(batchId, `the batch_authorize result names the batch: ${lastText}`)
        handoff.batchId = batchId
        handoff.step = 2
        yield* emitToolCall(PORTFOLIO_TOOL, {
          action: 'batch_open',
          batchId,
          items: [{
            workspace: handoff.pending.workspace,
            feature: handoff.pending.feature,
            plan: [runPlan(handoff.pending.feature, '01')],
          }],
        }, toolCallId())
        return
      }
      if (handoff.step === 2 && last?.role === 'tool') {
        assert.match(lastText, /started 1 item/u)
        handoff.openedText = lastText
        handoff.step = 0
        yield* emitText('Handed the requirement to a Run Orchestrator.')
        return
      }
      if (handoff.step === 0) {
        // The Host prompt goes through the Session prompt queue. The DSH skill
        // pre-step also injects the workspace-dispatch skill for it, so scan the
        // whole message batch rather than only the last message.
        const found = findHandoffMessage(messages)
        if (found !== undefined && !handoff.handledPanels.has(found.text)) {
          handoff.handledPanels.add(found.text)
          handoff.prompts += 1
          handoff.pending = found.payload
          handoff.lastHandoffText = found.text
          handoff.lastHandoffSource = found.message.source
          handoff.step = 1
          yield* emitToolCall(PORTFOLIO_TOOL, {
            action: 'batch_authorize',
            items: [{ workspace: found.payload.workspace, feature: found.payload.feature }],
          }, toolCallId())
          return
        }
      }
      yield* emitText('acknowledged')
    }
  }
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

async function waitUntil(predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function readJson(name, fallback) {
  try {
    return JSON.parse(await readFile(join(host.home, 'data', STATE_DIR, name), 'utf8'))
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return fallback
    throw error
  }
}

async function callAuthority(agent, payload) {
  const execution = await ctx.commands.execute(
    agent,
    `/superagent-authority ${JSON.stringify(payload)}`,
    [],
    new AbortController().signal,
  )
  if (execution === undefined) return { ok: false, text: 'command not registered', value: undefined }
  if (execution.result.kind === 'error') return { ok: false, text: execution.result.text, value: undefined }
  let value
  try {
    value = JSON.parse(execution.result.text ?? '')
  } catch {
    value = undefined
  }
  return { ok: true, text: execution.result.text ?? '', value }
}

async function grantRecords(workspace, feature) {
  const state = await readJson('run-grants.json', { grants: {} })
  return Object.values(state.grants ?? {}).filter(grant => (
    grant.feature === feature && grant.workspace === workspace
  ))
}

async function runRecord(workspace, feature) {
  const state = await readJson('runs.json', { runs: {} })
  return state.runs?.[`${workspace}\u0000${feature}`]
}

async function createBoundWorkspace(label, title = `${label} workbench`) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, { title })
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), agent }
}

async function writeSpec(workspace, feature) {
  const directory = join(workspace, '.scratch', feature)
  await mkdir(join(directory, 'issues'), { recursive: true })
  await writeFile(join(directory, 'spec.md'), `# ${feature} spec\n\nBuild the widget.\n`, 'utf8')
}

async function writeTicket(workspace, feature, number = '01', blockedBy = 'None (can start immediately)') {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `${number}-build-widget.md`), ticketBody(number, 'Build widget', blockedBy), 'utf8')
}

async function writeReadyFeature(workspace, feature) {
  await writeSpec(workspace, feature)
  await writeTicket(workspace, feature)
}

/**
 * Seed one run record with the requested status without clobbering other
 * records in the shared Host state. `running` / `waiting-integration` project
 * to the `running` / `waiting` stages while the pending ticket keeps
 * `counts.ready === 1`.
 */
async function writeRunRecord(agent, workspace, feature, status) {
  const directory = join(host.home, 'data', STATE_DIR)
  await mkdir(directory, { recursive: true })
  const path = join(directory, 'runs.json')
  let state
  try {
    state = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      state = { version: 1, sessions: {}, runs: {}, leases: {} }
    } else {
      throw error
    }
  }
  const now = new Date().toISOString()
  state.runs ??= {}
  state.runs[`${workspace}\u0000${feature}`] = {
    workspace,
    feature,
    planningSessionId: agent.id,
    owner: agent.id,
    grantId: `grant-panel-run-${feature}`,
    status,
    startedAt: now,
    updatedAt: now,
    maxConcurrent: 1,
    tasks: {},
  }
  await writeFile(path, JSON.stringify(state, null, 2), 'utf8')
}

async function ensureController() {
  if (controllerSessionId !== undefined) return ctx.agents.get(controllerSessionId)
  const base = await freshDir('panel-run-anchor')
  anchorAgent = await newAgent('panel-run-anchor-main', base)
  const first = await callPanel(ctx, anchorAgent, { action: 'controller-session' })
  assert.equal(first.ok, true, first.text)
  controllerSessionId = first.value.sessionId
  await waitIdle(ctx.agents.get(controllerSessionId))
  return ctx.agents.get(controllerSessionId)
}

function controllerPanelPromptEvents(controller) {
  return controller.session.snapshotEvents().filter(event => (
    event.type === 'user/message'
      && event.data?.source?.kind === 'superagent-session-notification'
      && event.data?.source?.notification === 'requirement-handoff'
  ))
}

before(async () => {
  host = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
`,
  })
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
  disposers.push(ctx.llm.registerAdapter(['harness-fake'], new (createRequirementAdapter())()))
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

test('the options the panel reads list this Workspace requirements with the feature-state ready predicate', async () => {
  const target = await createBoundWorkspace('panel-run-list')
  await writeReadyFeature(target.workspace, 'alpha')
  await writeSpec(target.workspace, 'blocked-only')
  await writeTicket(target.workspace, 'blocked-only', '01', '01')

  const listed = await callAuthority(target.agent, { action: 'options' })
  assert.equal(listed.ok, true, listed.text)
  const row = listed.value.workspaces.find(workspace => workspace.root === target.workspace)
  assert.ok(row, 'the bound Workspace is among the option rows the panel filters')
  assert.equal(row.title, 'panel-run-list workbench')
  const alpha = row.features.indexOf('alpha')
  assert.notEqual(alpha, -1)
  assert.equal(row.featureStates[alpha].name, 'alpha')
  assert.equal(row.featureStates[alpha].hasSpec, true)
  assert.equal(row.featureStates[alpha].counts.ready, 1)
  const blocked = row.features.indexOf('blocked-only')
  assert.notEqual(blocked, -1)
  assert.equal(row.featureStates[blocked].hasSpec, true)
  assert.equal(row.featureStates[blocked].counts.ready, 0)

  const empty = await createBoundWorkspace('panel-run-empty')
  const none = await callAuthority(empty.agent, { action: 'options' })
  assert.equal(none.ok, true, none.text)
  const emptyRow = none.value.workspaces.find(workspace => workspace.root === empty.workspace)
  assert.ok(emptyRow)
  assert.deepEqual(emptyRow.features, [])
})

test('the click hands the requirement to the controller, which dispatches the orchestrator and is the only grant author', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('panel-run-click')
  await writeReadyFeature(target.workspace, 'demo')

  const before = handoff.prompts
  handoff.step = 0
  handoff.openedText = undefined
  handoff.batchId = undefined

  const handed = await callPanel(ctx, target.agent, { action: 'run-requirement', feature: 'demo' })
  assert.equal(handed.ok, true, handed.text)
  assert.equal(handed.value.status, 'handed-to-controller')
  assert.equal(handed.value.workspace, target.workspace)
  assert.equal(handed.value.feature, 'demo')
  assert.equal(handed.value.controllerSessionId, controllerSessionId)

  // The Host really queued a user message on the controller Session, with the
  // human /workspace-dispatch command on its first line.
  await waitUntil(() => handoff.openedText !== undefined, 'the controller to dispatch the orchestrator')
  assert.equal(handoff.prompts, before + 1, 'the click sent exactly one controller handoff')
  assert.equal(handoff.lastHandoffSource?.kind, 'superagent-session-notification',
    'the controller reads the handoff as a Host notification card')
  const handoffCard = JSON.parse(handoff.lastHandoffText ?? '{}')
  assert.equal(handoffCard.k, 'requirement-handoff')
  assert.equal(handoffCard.a.wt, 'panel-run-click workbench')
  assert.equal(handoffCard.a.f, 'demo')
  assert.equal(handoffCard.a.ws, target.workspace)
  assert.deepEqual(handoff.pending, {
    workspace: target.workspace,
    workspaceTitle: 'panel-run-click workbench',
    feature: 'demo',
  })

  const events = controller.session.snapshotEvents()
  assert.ok(
    events.some(event => event.type === 'user/message'
      && event.data.source?.kind === 'superagent-session-notification'
      && event.data.source?.notification === 'requirement-handoff'),
    'the controller received the requirement handoff card',
  )
  assert.ok(controllerPanelPromptEvents(controller).length >= 1)

  const batchState = await readJson('batches.json', { batches: {} })
  const opened = batchState.batches[handoff.batchId]
  assert.ok(opened, 'the controller batch record exists')
  assert.equal(opened.items.length, 1)
  assert.equal(opened.items[0].status, 'started')
  assert.equal(opened.items[0].workspace, target.workspace)
  assert.equal(opened.items[0].feature, 'demo')
  assert.equal(typeof opened.items[0].orchestrator, 'string')
  assert.equal(typeof opened.items[0].grantId, 'string')

  await waitUntil(async () => {
    const grants = await grantRecords(target.workspace, 'demo')
    return grants.length === 1
  }, 'the controller grant record')
  const grants = await grantRecords(target.workspace, 'demo')
  assert.equal(grants.length, 1)
  assert.equal(grants[0].authorizedBy, controllerSessionId, 'the controller is the grant author')
  assert.equal(grants[0].orchestrator, opened.items[0].orchestrator)
  assert.equal(grants[0].id, opened.items[0].grantId)
  assert.equal(grants[0].workspace, target.workspace)
  assert.equal(grants[0].feature, 'demo')
  assert.equal(
    grants.some(grant => grant.authorizedBy === String(target.agent.id)),
    false,
    'the Domain Lead produced no grant',
  )

  // The Domain Lead never called the run tool; its only new record is the
  // panel command that the human click issued.
  const toolCalls = target.agent.session.snapshotEvents().filter(event => event.type === 'tool/call'
    && JSON.stringify(event.data ?? '').includes('superagent_run'))
  assert.deepEqual(toolCalls, [], 'the Domain Lead did not issue any run authorization')

  // The batch the controller wrote is the one the controller authorized.
  assert.equal(opened.authorizedBy, controllerSessionId)
  assert.ok(opened.invocationSeq > 0, 'the relayed human invocation was consumed as the authorization evidence')
})

test('a not-ready or unknown requirement is refused with a readable reason and writes nothing', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('panel-run-refuse')
  await writeSpec(target.workspace, 'no-ready')

  const promptsBefore = handoff.prompts
  const grantsBefore = Object.keys((await readJson('run-grants.json', { grants: {} })).grants ?? {}).length
  const notReady = await callPanel(ctx, target.agent, { action: 'run-requirement', feature: 'no-ready' })
  assert.equal(notReady.ok, false)
  const notReadyError = JSON.parse(notReady.text).error
  assert.equal(notReadyError.code, 'requirement-not-runnable')
  assert.match(notReadyError.message, /no ready Task/u)
  assert.match(notReadyError.message, /no-ready/u)

  const unknown = await callPanel(ctx, target.agent, { action: 'run-requirement', feature: 'ghost' })
  assert.equal(unknown.ok, false)
  assert.equal(JSON.parse(unknown.text).error.code, 'requirement-not-found')

  const notPlanning = await callPanel(ctx, anchorAgent, { action: 'run-requirement', feature: 'no-ready' })
  assert.equal(notPlanning.ok, false)
  assert.equal(JSON.parse(notPlanning.text).error.code, 'not-main-session')

  // No handoff prompt was queued and no grant was written by the refused clicks.
  assert.equal(handoff.prompts, promptsBefore)
  const grantsAfter = Object.keys((await readJson('run-grants.json', { grants: {} })).grants ?? {}).length
  assert.equal(grantsAfter, grantsBefore)
  assert.equal(controllerPanelPromptEvents(controller).length, 1,
    'only the earlier successful handoff reached the controller')
  assert.equal(await runRecord(target.workspace, 'no-ready'), undefined)
})

test('a running or waiting requirement with ready tickets is refused by the Host and writes nothing', async () => {
  await ensureController()
  const target = await createBoundWorkspace('panel-run-in-progress')
  await writeReadyFeature(target.workspace, 'running-demo')
  await writeReadyFeature(target.workspace, 'waiting-demo')
  await writeRunRecord(target.agent, target.workspace, 'running-demo', 'running')
  await writeRunRecord(target.agent, target.workspace, 'waiting-demo', 'waiting-integration')

  // The projection really shows this cycle-10 combination: the stage is in
  // progress while counts.ready is still 1.
  const listed = await callAuthority(target.agent, { action: 'options' })
  assert.equal(listed.ok, true, listed.text)
  const row = listed.value.workspaces.find(workspace => workspace.root === target.workspace)
  assert.ok(row, 'the bound Workspace is among the option rows the panel filters')
  const expected = [['running-demo', 'running'], ['waiting-demo', 'waiting']]
  for (const [feature, stage] of expected) {
    const index = row.features.indexOf(feature)
    assert.notEqual(index, -1)
    assert.equal(row.featureStates[index].stage, stage)
    assert.equal(row.featureStates[index].hasSpec, true)
    assert.equal(row.featureStates[index].counts.ready, 1)
  }

  const promptsBefore = handoff.prompts
  const grantsBefore = Object.keys((await readJson('run-grants.json', { grants: {} })).grants ?? {}).length

  for (const [feature, stage] of expected) {
    const refused = await callPanel(ctx, target.agent, { action: 'run-requirement', feature })
    assert.equal(refused.ok, false, `${feature} must be refused`)
    const error = JSON.parse(refused.text).error
    assert.equal(error.code, 'requirement-not-runnable')
    assert.match(error.message, new RegExp(`stage is ${stage}`, 'u'))
    assert.match(error.message, /not ready/u)
    assert.match(error.message, new RegExp(feature, 'u'))
  }

  // Neither refused click queued a controller prompt nor wrote a grant.
  assert.equal(handoff.prompts, promptsBefore)
  const grantsAfter = Object.keys((await readJson('run-grants.json', { grants: {} })).grants ?? {}).length
  assert.equal(grantsAfter, grantsBefore)
  // The seeded run records were not rewritten by the refused clicks.
  assert.equal((await runRecord(target.workspace, 'running-demo'))?.status, 'running')
  assert.equal((await runRecord(target.workspace, 'waiting-demo'))?.status, 'waiting-integration')
})
