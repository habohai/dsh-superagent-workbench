import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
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
  emitText,
  emitToolCall,
  ticketBody,
} from './helpers/workspace-run-script.mjs'

const PORTFOLIO_TOOL = 'superagent_portfolio'
const WORKSPACE_TOOL = 'superagent_workspace'

let host
let ctx
let LlmAdapter
let controllerSessionId
const handles = []
const disposers = []

/** The scripted controller flow for the current test. */
let scenario = null
let step = 0
let controllerToolNames = []
/** Every tool-name list the real Host sent to the controller adapter. */
const controllerToolCalls = []
/** Domain Lead Session that scripts a /workspace-dispatch handoff; null outside that test. */
let domainLeadDispatch = null
let domainLeadToolNames = []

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

function lastMessageText(message) {
  if (message === undefined) return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter(block => block?.type === 'text')
    .map(block => block.text)
    .join('')
}

function toolCallId() {
  return `dispatch-call-${Math.random().toString(36).slice(2)}`
}

function errorCode(result) {
  return result.result.error?.info?.code
    ?? /\[([a-z-]+)\]\s*$/u.exec(result.text)?.[1]
}

/** Parse the option list the Host renders in the no-argument dispatch_options message. */
function parseCardOptions(text) {
  const marker = 'multi-select ask_user_question card: '
  const start = text.indexOf(marker)
  assert.notEqual(start, -1, `the dispatch_options message lists the card options: ${text}`)
  const body = text.slice(start + marker.length).replace(/\.$/u, '')
  return body.split('; ').map((part) => {
    const match = /^(.*) · (.*) \((ready|not ready) at (.*)\)$/u.exec(part)
    assert.notEqual(match, null, `dispatch_options renders one option per requirement: ${part}`)
    const [, workspaceTitle, feature, ready, workspace] = match
    return { label: `${workspaceTitle} · ${feature}`, workspaceTitle, feature, ready: ready === 'ready', workspace }
  })
}

/** Parse "Resolved 1 short id(s): <id> -> <root> <feature>." out of the message. */
function parseResolvedItems(text) {
  const match = /Resolved \d+ short id\(s\): (.+?)\.$/u.exec(text)
  assert.notEqual(match, null, `the dispatch_options message reports the unique resolution: ${text}`)
  return match[1].split('; ').map((entry) => {
    const resolved = /^(.+?) -> (.+) ([^\s]+)$/u.exec(entry)
    assert.notEqual(resolved, null, `a resolved short id names its full root and feature: ${entry}`)
    return { workspace: resolved[2], feature: resolved[3] }
  })
}

function createDispatchAdapter() {
  return class DispatchAdapter extends LlmAdapter {
  async *stream(options) {
    if (options.purpose === 'session-title') {
      yield* emitText('title')
      return
    }
    const toolNames = (options.tools ?? []).map(tool => tool.name)
    if (/# Task Packet \S+ — /u.test(messageText(options))) {
      yield* emitText('dispatch Worker acknowledgement')
      return
    }
    if (domainLeadDispatch !== null && String(options.sessionId) === domainLeadDispatch.sessionId) {
      // The Domain Lead reads the injected /workspace-dispatch skill and hands
      // the named requirement to the controller with the run-requirement
      // action; it never calls the controller-only portfolio tool.
      domainLeadToolNames = toolNames
      const last = (options.messages ?? []).at(-1)
      if (last?.role === 'user' && last.source?.kind === 'skill-invocation'
        && last.source?.name === 'workspace-dispatch') {
        yield* emitToolCall(WORKSPACE_TOOL, {
          action: 'run-requirement',
          feature: domainLeadDispatch.argument,
        }, toolCallId())
        return
      }
      if (last?.role === 'tool') {
        yield* emitText('Handed the requirement to the Portfolio Controller.')
        return
      }
      yield* emitText('acknowledged')
      return
    }
    if (String(options.sessionId) !== controllerSessionId) {
      yield* emitText('acknowledged')
      return
    }
    controllerToolNames = toolNames
    controllerToolCalls.push(toolNames)
    const messages = options.messages ?? []
    const last = messages.at(-1)

    // A Domain Lead handoff is a Host notification card, not a human
    // /workspace-dispatch message. Read the pair from the card and authorize
    // exactly that pair: the card is the authorization evidence.
    if (last?.role === 'user' && last.source?.kind === 'superagent-session-notification'
      && last.source?.notification === 'requirement-handoff') {
      const card = JSON.parse(lastMessageText(last))
      const items = [{ workspace: card.a.ws, feature: card.a.f }]
      scenario.authorizedItems = items
      yield* emitToolCall(PORTFOLIO_TOOL, { action: 'batch_authorize', items }, toolCallId())
      step = 3
      return
    }

    // A fresh human /workspace-dispatch invocation (the Host injected the
    // workspace-dispatch skill) starts a new scripted dispatch flow.
    if (last?.role === 'user' && last.source?.kind === 'skill-invocation'
      && last.source?.name === 'workspace-dispatch' && scenario !== null) {
      step = 1
      if (scenario.kind === 'card') {
        yield* emitToolCall(PORTFOLIO_TOOL, { action: 'dispatch_options' }, toolCallId())
      } else {
        yield* emitToolCall(
          PORTFOLIO_TOOL,
          { action: 'dispatch_options', shortIds: scenario.shortIds },
          toolCallId(),
        )
      }
      return
    }

    if (last?.role !== 'tool') {
      yield* emitText('acknowledged')
      return
    }
    const toolText = lastMessageText(last)

    if (step === 1) {
      scenario.dispatchOptionsText = toolText
      if (scenario.kind === 'card') {
        const options = parseCardOptions(toolText)
        scenario.parsedCardOptions = options
        scenario.labelToItem = new Map(options.map(option => [
          option.label,
          { workspace: option.workspace, feature: option.feature },
        ]))
        yield* emitToolCall('ask_user_question', {
          questions: [{
            id: 'workspace-dispatch-choice',
            header: 'Workspace dispatch',
            question: scenario.question ?? 'Which requirement(s) should I dispatch?',
            multi_select: true,
            options: options.map(option => ({
              label: option.label,
              description: `${option.ready ? 'ready' : 'not ready'} — full Workspace root: ${option.workspace}`,
            })),
          }],
        }, toolCallId())
        step = 2
        return
      }
      if (toolText.includes('Ambiguous ')) {
        yield* emitToolCall('ask_user_question', {
          questions: [{
            id: 'workspace-dispatch-ambiguous',
            header: 'Choose the Workspace',
            question: `The short id ${scenario.shortIds[0]} matches several known Workspaces. Which full path should I dispatch?`,
            options: scenario.candidates.map(candidate => ({
              label: `${candidate.workspaceTitle} · ${candidate.feature} — ${candidate.workspace}`,
              description: `Full Workspace root path: ${candidate.workspace}`,
            })),
          }],
        }, toolCallId())
        step = 2
        return
      }
      if (toolText.includes('Resolved ')) {
        const items = parseResolvedItems(toolText)
        scenario.authorizedItems = items
        yield* emitToolCall(PORTFOLIO_TOOL, { action: 'batch_authorize', items }, toolCallId())
        step = 3
        return
      }
      step = 0
      yield* emitText(`The short id could not be resolved: ${toolText}`)
      return
    }

    if (step === 2) {
      scenario.answerText = toolText
      const payload = JSON.parse(toolText)
      const selected = payload.answers.flatMap(answer => answer.selected)
      scenario.selectedLabels = selected
      const items = selected.map(label => scenario.labelToItem.get(label))
      scenario.authorizedItems = items
      yield* emitToolCall(PORTFOLIO_TOOL, { action: 'batch_authorize', items }, toolCallId())
      step = 3
      return
    }

    if (step === 3) {
      scenario.batchAuthorizeText = toolText
      step = 0
      yield* emitText('Authorized the chosen requirements.')
      return
    }

    yield* emitText('acknowledged')
  }
}
}

function batchStatePath() {
  return join(host.home, 'data', 'dsh-superagent-workbench', 'batches.json')
}

function workspaceStatePath() {
  return join(host.home, 'data', 'dsh-superagent-workbench', 'workspaces.json')
}

async function readBatchState() {
  try {
    return JSON.parse(await readFile(batchStatePath(), 'utf8'))
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { version: 1, batches: {}, sessions: {} }
    }
    throw error
  }
}

async function readGrantState() {
  const path = join(host.home, 'data', 'dsh-superagent-workbench', 'run-grants.json')
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { version: 1, grants: {} }
    }
    throw error
  }
}

async function waitIdle(agent, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

async function waitUntil(check, message, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(message)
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

async function createBoundWorkspace(label, title) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, { title })
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), agent }
}

async function writeFeature(workspace, feature) {
  const directory = join(workspace, '.scratch', feature)
  await mkdir(join(directory, 'issues'), { recursive: true })
  await writeFile(join(directory, 'spec.md'), `# ${feature} spec\n\nBuild the widget.\n`, 'utf8')
  await writeFile(join(directory, 'issues', '01-build-widget.md'), ticketBody('01', 'Build widget'), 'utf8')
}

async function ensureController() {
  if (controllerSessionId !== undefined) return ctx.agents.get(controllerSessionId)
  const anchorBase = await freshDir('dispatch-anchor')
  const anchor = await newAgent('dispatch-anchor-main', anchorBase)
  const first = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(first.ok, true, first.text)
  controllerSessionId = first.value.sessionId
  await waitIdle(ctx.agents.get(controllerSessionId))
  return ctx.agents.get(controllerSessionId)
}

/** Send one explicit human /workspace-dispatch invocation to the controller. */
async function invokeDispatch(controller, text = '/workspace-dispatch') {
  controller.followup({
    id: `dispatch-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await waitIdle(controller)
  assert.ok(
    controller.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === 'workspace-dispatch'),
    'the real Host injected the workspace-dispatch skill for the human invocation',
  )
}

function answerQuestions(answerLabels) {
  return ctx.on('user-questions/request', async (request) => {
    scenario.questions.push(request)
    scenario.batchStateBeforeAnswer = await readBatchState()
    return {
      answers: request.questions.map(question => ({
        id: question.id,
        selected: typeof answerLabels === 'function' ? answerLabels(question) : [...answerLabels],
      })),
    }
  })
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
  // The shared fixture mounts the plugin module directly instead of loading
  // the package bundle, so its `cordis.patch.yml` rows are not applied.
  // Install the real preset registry and the real Portfolio Controller
  // declaration from that patch exactly as the profile loader would; the
  // controller `ensure` path then creates its Session under the dedicated
  // preset instead of inheriting the deployment default.
  const yaml = await import(pathToFileURL(join(host.install, '..', '..', 'js-yaml', 'dist', 'js-yaml.mjs')).href)
  const jsTag = new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: data => data })
  const patch = yaml.load(await readFile(join(host.workspace, 'cordis.patch.yml'), 'utf8'), {
    schema: yaml.DEFAULT_SCHEMA.extend([jsTag]),
  })
  const presetRow = patch
    .flatMap(entry => Array.isArray(entry.insert) ? entry.insert : [])
    .find(entry => entry.id === 'preset-superagent-portfolio-controller')
  assert.ok(presetRow, 'the bundle patch declares the Portfolio Controller preset')
  const { default: Registry } = await import(pathToFileURL(
    join(host.install, '..', 'dsh-agent-preset-registry', 'lib', 'index.js'),
  ).href)
  await ctx.plugin(Registry, {})
  const { default: AgentPreset } = await import(pathToFileURL(
    join(host.install, '..', 'dsh-agent-preset', 'lib', 'index.js'),
  ).href)
  await ctx.plugin(AgentPreset, presetRow.config)
  // The real Host may provide the Feishu gateway's send tool. It is the one
  // non-read-only name in the allowlist; register a fake so the exact request
  // tool set can be compared with PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST.
  const disposeFeishuSend = ctx.tools.register({
    name: 'feishu_send_to_chat',
    description: 'Fake Feishu gateway send tool for the controller tool-set assertion.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute() { return 'sent' },
  })
  disposers.push(disposeFeishuSend)

  // Mount the real installed Computer Use provider in this real Host, exactly
  // as the desktop profile does. It registers `cua_run_code` as an Agent
  // own-scope tool; the controller preset's native root allow list must still
  // keep every controller model request equal to the role allowlist.
  const computerUse = await import(pathToFileURL(
    join(host.install, '..', 'dsh-computer-use', 'lib', 'index.js'),
  ).href)
  await ctx.plugin(computerUse.default, {})
  const cuaMacos = await import(pathToFileURL(
    join(host.install, '..', 'dsh-cua-macos', 'lib', 'index.js'),
  ).href)
  await ctx.plugin(cuaMacos.default ?? cuaMacos, cuaMacos.Config({ agentPreset: 'ptc', progressiveDisclosure: false }))
  // A plain Agent outside the controller preset proves the provider is
  // active: its own scope really carries cua_run_code in this Host.
  const cuaProbe = await ctx.agents.create({
    sessionId: 'cua-provider-probe',
    meta: { cwd: host.home },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  handles.push(cuaProbe)
  await waitUntil(
    () => ctx.tools.getAll(cuaProbe.agent).some(tool => tool.name === 'cua_run_code'),
    'the real CUA provider registered cua_run_code own-scope on a live Agent',
  )
  const dispose = ctx.llm.registerAdapter(['harness-fake'], new (createDispatchAdapter())())
  disposers.push(dispose)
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

test('the controller whitelist includes ask_user_question and the dispatch skill is the only run entry', async () => {
  const controller = await ensureController()
  assert.ok(controllerToolNames.includes('ask_user_question'),
    'the real controller model request carries the ask_user_question tool after the whitelist change')
  assert.ok(controllerToolNames.includes(PORTFOLIO_TOOL))

  const { PORTFOLIO_CONTROLLER_AGENT_PRESET, PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST } = await import(
    pathToFileURL(join(host.workspace, 'lib', 'portfolio-controller.js')).href
  )
  assert.deepEqual(
    [...PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST],
    ['read', 'glob', 'grep', 'ask_user_question', PORTFOLIO_TOOL, 'feishu_send_to_chat'],
  )
  // The freshly minted persistent controller recorded the dedicated preset,
  // not the deployment default; that preset's native allow list is the exact
  // model-visible ceiling asserted below.
  assert.equal(PORTFOLIO_CONTROLLER_AGENT_PRESET, 'superagent-portfolio-controller')
  assert.equal(controller.session.header.agentPreset, PORTFOLIO_CONTROLLER_AGENT_PRESET,
    'the new controller Session recorded the dedicated controller preset')
  const registry = ctx.get('agentPresets')
  assert.equal(registry.composedPreset(controller.ctx), PORTFOLIO_CONTROLLER_AGENT_PRESET,
    'the live controller Agent is composed under the dedicated preset')
  assert.equal(registry.presetForSession(controller.session), PORTFOLIO_CONTROLLER_AGENT_PRESET,
    'the first turn did not fall back to the deployment default preset')
  const presetRow = (await registry.list()).find(row => row.id === PORTFOLIO_CONTROLLER_AGENT_PRESET)
  assert.equal(presetRow?.broken, undefined, 'the dedicated controller preset activates without a diagnostic')

  for (const removed of ['workspace-run', 'workspace-implement-spec', 'workspace-batch']) {
    assert.equal(await ctx.skills.get(removed), undefined, `the removed /${removed} skill is not registered`)
  }
  const dispatch = await ctx.skills.get('workspace-dispatch')
  assert.ok(dispatch, 'the one workspace-dispatch skill is registered')
  assert.equal(dispatch.provider, 'dsh-superagent-workbench')
  assert.equal(dispatch.invocation.modelInvocable, false, 'the model cannot invoke workspace-dispatch')
  assert.equal(dispatch.invocation.userInvocable, true, 'the human can invoke /workspace-dispatch')
  assert.match(dispatch.content, /ask_user_question/)
  assert.match(dispatch.content, /multi_select/)
  assert.match(dispatch.content, /dispatch_options/)
  assert.match(dispatch.content, /shortIds/)

  // The model cannot authorize on its own: no human /workspace-dispatch
  // invocation has happened in this controller Session yet.
  const target = await createBoundWorkspace('dispatch-no-invocation', 'no invocation workbench')
  await writeFeature(target.workspace, 'demo')
  const unauthorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [{ workspace: target.workspace, feature: 'demo' }],
  })
  assert.equal(unauthorized.isError, true)
  assert.equal(errorCode(unauthorized), 'human-invocation-required')
  assert.match(unauthorized.text, /workspace-dispatch/u)
  assert.deepEqual(Object.keys((await readBatchState()).batches), [],
    'a model-invented authorization writes no batch')
})

test('every controller model request equals the exact role allowlist even with CUA own-scope cua_run_code and late registrations', async () => {
  const controller = await ensureController()
  const { PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST } = await import(
    pathToFileURL(join(host.workspace, 'lib', 'portfolio-controller.js')).href
  )
  const expected = [...PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST].sort()
  assert.deepEqual(expected, [
    'ask_user_question', 'feishu_send_to_chat', 'glob', 'grep', 'read', PORTFOLIO_TOOL,
  ])
  assert.ok(expected.includes('cua_run_code') === false, 'cua_run_code is never part of the controller allowlist')
  assert.ok(controllerToolCalls.length > 0, 'the controller adapter recorded its model request tool lists')
  for (const tools of controllerToolCalls) {
    assert.deepEqual([...tools].sort(), expected,
      `a controller model request carries exactly the allowlist: ${[...tools].sort().join(', ')}`)
  }
  const baseline = [...controllerToolCalls.at(-1)].sort()

  // The real CUA provider mounted in this Host already registers
  // `cua_run_code` as an Agent own-scope tool (its plain probe Agent sees it).
  // Also mint the same child-scope registration shape for a late own-scope
  // probe tool and register late inherited tools after the controller Agent
  // was composed. `tools.restrict` cannot filter own-scope registrations or
  // late names; only the preset's native root allow list can.
  const { createScope } = await import(pathToFileURL(
    join(host.install, '..', 'dsh-scope', 'lib', 'index.js'),
  ).href)
  const ownScope = createScope(controller.ctx, controller)
  const lateTool = name => ({
    name,
    description: `Own-scope / late registration probe: ${name}.`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute() { return 'late' },
  })
  const disposeOwnScopeProbe = ownScope.ctx.tools.register(lateTool('probe_own_scope_tool'))
  const disposeLate = [
    ctx.tools.register(lateTool('probe_late_tool')),
    ctx.tools.register(lateTool('probe_second_late_tool')),
  ]
  try {
    // The own-scope probe is real but invisible to the unscoped registry, and
    // the late inherited registrations are real in the global view. Only the
    // preset ceiling keeps them out of the controller request.
    assert.equal(ctx.tools.get('probe_own_scope_tool'), undefined,
      'the probe tool was registered in the Agent own scope, not as an inherited tool')
    const globalNames = ctx.tools.getAll().map(tool => tool.name)
    for (const name of ['probe_late_tool', 'probe_second_late_tool']) {
      assert.ok(globalNames.includes(name), `the late inherited tool ${name} is registered`)
    }
    assert.ok(ctx.tools.getAll().some(tool => tool.name === 'bash'),
      'the Host global view still carries bash, which the controller must not see')
    const before = controllerToolCalls.length
    controller.followup({
      id: `late-tools-${Math.random().toString(36).slice(2)}`,
      role: 'user',
      content: [{ type: 'text', text: 'report status after the tool registry changed' }],
      source: { kind: 'user' },
    })
    await waitIdle(controller)
    await waitUntil(() => controllerToolCalls.length > before, 'the controller model request after late registration')
    for (const tools of controllerToolCalls) {
      assert.deepEqual([...tools].sort(), expected,
        `every controller request, with CUA mounted and after own-scope and late registrations, equals the allowlist: ${[...tools].sort().join(', ')}`)
    }
    assert.deepEqual([...controllerToolCalls.at(-1)].sort(), baseline,
      'CUA own-scope cua_run_code, the own-scope probe and late inherited tools do not change the controller model-visible tool set')
    // The guard remains defence in depth and still refuses CUA's own-scope tool.
    const denied = ctx.tools.checkGuards({ name: 'cua_run_code', arguments: {}, agent: controller })
    assert.equal(denied?.info?.code, 'PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED')
    for (const name of ['cua_run_code', 'probe_own_scope_tool']) {
      assert.equal(ctx.tools.get(name, controller), undefined,
        `the controller native root exposes no ${name} entry even on its own scope`)
    }
  } finally {
    disposeOwnScopeProbe()
    for (const dispose of disposeLate.reverse()) {
      try { dispose() } catch { /* Host may already have disposed it */ }
    }
    await ownScope.dispose()
  }
})

test('the no-argument multi-select card: one chosen requirement is a single-item batch and several are a multi-item batch', async () => {
  const controller = await ensureController()
  const one = await createBoundWorkspace('dispatch-card-one', 'card one workbench')
  const two = await createBoundWorkspace('dispatch-card-two', 'card two workbench')
  await writeFeature(one.workspace, 'alpha')
  await writeFeature(one.workspace, 'beta')
  await writeFeature(two.workspace, 'gamma')

  scenario = {
    kind: 'card',
    questions: [],
    answerLabels: ['card one workbench · alpha', 'card two workbench · gamma'],
  }
  const before = await readBatchState()
  const off = answerQuestions(scenario.answerLabels)
  try {
    await invokeDispatch(controller)
  } finally {
    off()
  }

  // The Host read listed every known requirement for the card.
  const ourLabels = [
    'card one workbench · alpha',
    'card one workbench · beta',
    'card two workbench · gamma',
  ]
  for (const label of ourLabels) {
    assert.ok(
      scenario.parsedCardOptions.some(option => option.label === label),
      `the Host read lists ${label} on the card`,
    )
  }
  assert.ok(scenario.parsedCardOptions
    .filter(option => option.workspace === one.workspace || option.workspace === two.workspace)
    .every(option => option.ready === true))

  const request = scenario.questions[0]
  assert.ok(request, 'the controller asked the human through ask_user_question')
  const question = request.questions[0]
  assert.equal(question.multiSelect, true, 'the card is a multi-select card')
  assert.equal(question.options.length, scenario.parsedCardOptions.length,
    'the card lists every requirement the Host read returned')
  assert.ok(question.options.some(option => option.label === 'card one workbench · alpha'))

  // Nothing is authorized before the human has actually chosen.
  const emptyBefore = scenario.batchStateBeforeAnswer
  assert.equal(Object.keys(emptyBefore.batches).length, Object.keys(before.batches).length,
    'the human answer is required before any batch record is written')

  const after = await readBatchState()
  const batches = Object.values(after.batches)
  const multi = batches.find(batch => batch.items.some(item => item.feature === 'alpha'))
  assert.ok(multi, 'the multi-select answer wrote a batch record')
  assert.equal(multi.items.length, 2, 'choosing two options produced a two-item batch')
  assert.deepEqual(
    multi.items.map(item => `${item.workspace} ${item.feature}`).sort(),
    [`${one.workspace} alpha`, `${two.workspace} gamma`].sort(),
  )
  assert.ok(multi.items.every(item => item.status === 'pending'))
  assert.equal(multi.authorizedBy, controllerSessionId)
  assert.ok(multi.items.every(item => (
    Date.parse(item.expiresAt) - Date.parse(item.submittedAt) === 24 * 60 * 60 * 1000
  )), 'the batch record keeps the 24 hour expiry')

  // The same invocation was consumed: a replay cannot authorize another batch.
  const replay = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [{ workspace: one.workspace, feature: 'beta' }],
  })
  assert.equal(replay.isError, true)
  assert.equal(errorCode(replay), 'human-invocation-consumed')

  // Now a fresh invocation and a single choice: a one-item batch.
  scenario = {
    kind: 'card',
    questions: [],
    answerLabels: ['card one workbench · beta'],
  }
  const singleOff = answerQuestions(scenario.answerLabels)
  try {
    await invokeDispatch(controller)
  } finally {
    singleOff()
  }
  const afterSingle = await readBatchState()
  const single = Object.values(afterSingle.batches).find(batch => (
    batch.items.length === 1 && batch.items[0].feature === 'beta'
  ))
  assert.ok(single, 'choosing one option produced exactly one one-item batch')
  assert.equal(single.items[0].workspace, one.workspace)
  assert.equal(single.items[0].status, 'pending')
})

test('a {workspaceTitle}.{feature} short id resolves by title (not a directory path) to the full Workspace root', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('dispatch-shortid', 'short id workbench')
  await writeFeature(target.workspace, 'demo')

  // The read-only resolution: it must match the Workspace TITLE, not its root path.
  const byTitle = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'dispatch_options',
    shortIds: ['short id workbench.demo'],
  })
  assert.equal(byTitle.isError, false, byTitle.text)
  assert.equal(byTitle.result.value.resolved.length, 1)
  assert.equal(byTitle.result.value.resolved[0].workspace, target.workspace)
  assert.equal(byTitle.result.value.resolved[0].feature, 'demo')
  assert.equal(byTitle.result.value.resolved[0].workspaceTitle, 'short id workbench')

  const byPath = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'dispatch_options',
    shortIds: [`${target.workspace}.demo`],
  })
  assert.equal(byPath.isError, false, byPath.text)
  assert.equal(byPath.result.value.resolved.length, 0)
  assert.equal(byPath.result.value.unresolved.length, 1,
    'a directory path is not a {workspace}.{feature} short id: it stays unresolved')

  scenario = {
    kind: 'shortid',
    shortIds: ['short id workbench.demo'],
    questions: [],
  }
  await invokeDispatch(controller, '/workspace-dispatch short id workbench.demo')

  // The card was never needed for a unique short id.
  assert.equal(scenario.questions.length, 0, 'a unique short id needs no question card')
  assert.ok(scenario.dispatchOptionsText.includes('Resolved 1 short id(s)'))
  assert.ok(scenario.dispatchOptionsText.includes(target.workspace))
  assert.deepEqual(scenario.authorizedItems, [{ workspace: target.workspace, feature: 'demo' }])

  const state = await readBatchState()
  const batch = Object.values(state.batches).find(candidate => (
    candidate.items.length === 1 && candidate.items[0].feature === 'demo'
    && candidate.items[0].workspace === target.workspace
  ))
  assert.ok(batch, 'the resolved short id authorized a one-item batch')
  assert.equal(batch.items[0].status, 'pending')
  assert.equal(batch.authorizedBy, controllerSessionId)
})

test('an ambiguous short id returns every candidate with its full path and authorizes only after the human chooses', async () => {
  const controller = await ensureController()
  const first = await createBoundWorkspace('dispatch-ambiguous-one', 'ambiguous one')
  const second = await createBoundWorkspace('dispatch-ambiguous-two', 'ambiguous two')
  await writeFeature(first.workspace, 'demo')
  await writeFeature(second.workspace, 'demo')
  await writeFeature(first.workspace, 'other')
  await writeFeature(second.workspace, 'other')

  // Legacy duplicate titles: the unique-title write rule does not retroactively
  // validate existing records, so rename both stored records to one title.
  const wsState = JSON.parse(await readFile(workspaceStatePath(), 'utf8'))
  wsState.workspaces[first.workspace].title = 'shared-title'
  wsState.workspaces[second.workspace].title = 'shared-title'
  await writeFile(workspaceStatePath(), `${JSON.stringify(wsState, null, 2)}\n`, 'utf8')

  const resolution = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'dispatch_options',
    shortIds: ['shared-title.demo'],
  })
  assert.equal(resolution.isError, false, resolution.text)
  assert.equal(resolution.result.value.resolved.length, 0)
  assert.equal(resolution.result.value.ambiguous.length, 1)
  const candidates = resolution.result.value.ambiguous[0].candidates
  assert.equal(candidates.length, 2, 'both same-named Workspaces are candidates, not a failure')
  assert.deepEqual(
    candidates.map(candidate => candidate.workspace).sort(),
    [first.workspace, second.workspace].sort(),
    'every candidate carries its full Workspace root path',
  )
  assert.ok(resolution.result.value.message.includes(first.workspace))
  assert.ok(resolution.result.value.message.includes(second.workspace))

  scenario = {
    kind: 'ambiguous',
    shortIds: ['shared-title.demo'],
    questions: [],
    candidates: candidates.map(candidate => ({
      workspace: candidate.workspace,
      workspaceTitle: candidate.workspaceTitle,
      feature: candidate.feature,
    })),
    labelToItem: new Map(candidates.map(candidate => [
      `${candidate.workspaceTitle} · ${candidate.feature} — ${candidate.workspace}`,
      { workspace: candidate.workspace, feature: candidate.feature },
    ])),
    answerLabels: (question) => {
      // Pick exactly the candidate whose label carries the chosen full path.
      const chosen = question.options.find(option => option.label.includes(first.workspace))
      assert.ok(chosen, 'the candidate label shows the full path to choose between')
      return [chosen.label]
    },
  }
  const before = await readBatchState()
  const off = answerQuestions(scenario.answerLabels)
  try {
    await invokeDispatch(controller, '/workspace-dispatch shared-title.demo')
  } finally {
    off()
  }

  assert.equal(scenario.questions.length, 1, 'the ambiguity is shown to the human before authorizing')
  const question = scenario.questions[0].questions[0]
  assert.notEqual(question.multiSelect, true, 'the ambiguity choice is a single candidate selection')
  assert.equal(question.options.length, 2)
  for (const candidate of candidates) {
    assert.ok(
      question.options.some(option => (
        option.label.includes(candidate.workspace)
        || (option.description ?? '').includes(candidate.workspace)
      )),
      `the ambiguity card shows the full path ${candidate.workspace}`,
    )
  }

  assert.equal(
    Object.keys(scenario.batchStateBeforeAnswer.batches).length,
    Object.keys(before.batches).length,
    'no batch exists until the human has chosen the candidate',
  )

  const state = await readBatchState()
  const batch = Object.values(state.batches).find(candidate => (
    candidate.items.some(item => item.feature === 'demo'
      && (item.workspace === first.workspace || item.workspace === second.workspace)
      && item.status === 'pending')
  ))
  assert.ok(batch, 'the chosen candidate was authorized after the human selection')
  const demoItem = batch.items.find(item => item.feature === 'demo')
  assert.equal(demoItem.workspace, first.workspace, 'only the chosen full-path candidate is authorized')
  assert.equal(batch.items.length, 1, 'the ambiguous choice produced a single-item batch')
})

/** Find one Domain Lead tool/call event by tool name and action. */
function domainLeadHandoffCall(agent, action) {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'tool/call' && event.data.name === WORKSPACE_TOOL)
    .map(event => {
      let parsed = {}
      try {
        parsed = JSON.parse(event.data.arguments)
      } catch {
        parsed = {}
      }
      return { event, parsed }
    })
    .find(entry => entry.parsed.action === action)
}

test('a Domain Lead /workspace-dispatch <feature> hands the requirement to the controller without authorizing it', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('dispatch-domain-lead', 'domain lead dispatch workbench')
  await writeFeature(target.workspace, 'demo')

  scenario = {
    kind: 'shortid',
    shortIds: ['domain lead dispatch workbench.demo'],
    questions: [],
  }
  step = 0
  domainLeadToolNames = []
  domainLeadDispatch = { sessionId: String(target.agent.id), argument: 'demo' }
  try {
    target.agent.followup({
      id: 'domain-lead-dispatch-feature',
      role: 'user',
      content: [{ type: 'text', text: '/workspace-dispatch demo' }],
      source: { kind: 'user' },
    })
    await waitIdle(target.agent)
    await waitUntil(async () => {
      const state = await readBatchState()
      return Object.values(state.batches).some(batch => batch.items.some(item => (
        item.workspace === target.workspace && item.feature === 'demo' && item.status === 'pending'
      )))
    }, 'the controller authorized the requirement handed over by the Domain Lead')
    await waitIdle(controller)
  } finally {
    domainLeadDispatch = null
  }

  const events = target.agent.session.snapshotEvents()
  assert.ok(
    events.some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === 'workspace-dispatch'),
    'the real Host injected the workspace-dispatch skill in the Domain Lead Session',
  )
  const handoff = domainLeadHandoffCall(target.agent, 'run-requirement')
  assert.ok(handoff, 'the Domain Lead called the superagent_workspace run-requirement action')
  assert.deepEqual(handoff.parsed, { action: 'run-requirement', feature: 'demo' })
  assert.ok(
    domainLeadToolNames.includes(WORKSPACE_TOOL),
    'the Domain Lead Session has the model-facing workspace handoff tool',
  )
  assert.equal(
    events.some(event => event.type === 'tool/call' && event.data.name === PORTFOLIO_TOOL),
    false,
    'the Domain Lead never calls the controller-only portfolio tool',
  )
  assert.equal(
    events.some(event => event.type === 'tool/call' && event.data.name === 'superagent_run'),
    false,
    'the Domain Lead never calls the run tool',
  )
  assert.ok(
    JSON.stringify(events).includes('Handed requirement \\"demo\\"'),
    'the Host returned the handed-to-controller result to the Domain Lead',
  )

  // The controller received one Host-authored requirement handoff card. It
  // replaces the old human /workspace-dispatch relay text as the authorization
  // evidence; no skill invocation is injected for it.
  const controllerEvents = controller.session.snapshotEvents()
  const handoffMessages = controllerEvents.filter(event => event.type === 'user/message'
    && event.data.source?.kind === 'superagent-session-notification'
    && event.data.source?.notification === 'requirement-handoff')
  assert.ok(handoffMessages.length >= 1, 'the controller received the requirement handoff card')
  const handoffMessage = handoffMessages.at(-1)
  const handoffText = handoffMessage.data.content
    .filter(block => block?.type === 'text').map(block => block.text).join('')
  const handoffCard = JSON.parse(handoffText)
  assert.equal(handoffCard.k, 'requirement-handoff')
  assert.equal(handoffCard.a.ws, target.workspace, 'the card names the bound Workspace root')
  assert.equal(handoffCard.a.wt, 'domain lead dispatch workbench', 'the card names the bound Workspace title')
  assert.equal(handoffCard.a.f, 'demo', 'the card names the feature')
  assert.equal(handoffCard.a.by, 'domain-lead', 'the card records that the Domain Lead relayed it')
  assert.match(handoffCard.n, /batch_authorize/u, 'the card states the next action')
  assert.equal(handoffText.includes('SUPERAGENT_PANEL_RUN_REQUIREMENT'), false,
    'the old panel relay marker is gone')

  // Only the controller wrote the batch: the Domain Lead issued no grant and
  // no batch, so the authorization evidence is consumed in the controller log.
  const state = await readBatchState()
  const batch = Object.values(state.batches).find(candidate => (
    candidate.items.length === 1
      && candidate.items[0].feature === 'demo'
      && candidate.items[0].workspace === target.workspace
  ))
  assert.ok(batch, 'the controller wrote the one-item batch for the handed requirement')
  assert.equal(batch.authorizedBy, controllerSessionId, 'the controller is the batch author')
  assert.equal(batch.items[0].status, 'pending')
  assert.ok(batch.invocationSeq > 0, 'the relayed invocation is the authorization evidence')
  assert.equal(
    Object.values(state.batches).some(candidate => candidate.authorizedBy === String(target.agent.id)),
    false,
    'the Domain Lead authored no batch',
  )
  const grants = Object.values((await readGrantState()).grants)
  assert.equal(
    grants.some(grant => grant.authorizedBy === String(target.agent.id)),
    false,
    'the Domain Lead authored no run grant',
  )
})

test('a Domain Lead /workspace-dispatch {workspaceTitle}.{feature} resolves the qualified id against its own Workspace', async () => {
  const controller = await ensureController()
  const target = await createBoundWorkspace('dispatch-domain-lead-qualified', 'qualified dispatch workbench')
  await writeFeature(target.workspace, 'demo')

  scenario = {
    kind: 'shortid',
    shortIds: ['qualified dispatch workbench.demo'],
    questions: [],
  }
  step = 0
  domainLeadToolNames = []
  domainLeadDispatch = {
    sessionId: String(target.agent.id),
    argument: 'qualified dispatch workbench.demo',
  }
  try {
    target.agent.followup({
      id: 'domain-lead-dispatch-qualified',
      role: 'user',
      content: [{ type: 'text', text: '/workspace-dispatch qualified dispatch workbench.demo' }],
      source: { kind: 'user' },
    })
    await waitIdle(target.agent)
    await waitUntil(async () => {
      const state = await readBatchState()
      return Object.values(state.batches).some(batch => batch.items.some(item => (
        item.workspace === target.workspace && item.feature === 'demo' && item.status === 'pending'
      )))
    }, 'the controller authorized the qualified-id requirement handed over by the Domain Lead')
    await waitIdle(controller)
  } finally {
    domainLeadDispatch = null
  }

  const handoff = domainLeadHandoffCall(target.agent, 'run-requirement')
  assert.ok(handoff, 'the Domain Lead called the run-requirement action with the qualified id')
  assert.deepEqual(handoff.parsed, {
    action: 'run-requirement',
    feature: 'qualified dispatch workbench.demo',
  })
  assert.ok(
    JSON.stringify(target.agent.session.snapshotEvents()).includes('Handed requirement \\"demo\\"'),
    'the Host resolved the qualified id to the feature and handed it over',
  )
  const state = await readBatchState()
  const batch = Object.values(state.batches).find(candidate => (
    candidate.items.some(item => item.workspace === target.workspace && item.feature === 'demo')
  ))
  assert.ok(batch, 'the controller authorized the resolved requirement')
  assert.equal(batch.authorizedBy, controllerSessionId)
})

test('an unbound Session is refused by run-requirement and no handoff message is queued', async () => {
  const controller = await ensureController()
  const base = await freshDir('dispatch-unbound')
  const agent = await newAgent('dispatch-unbound-main', base)
  const before = controller.session.snapshotEvents().length

  const refused = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'run-requirement',
    feature: 'demo',
  })
  assert.equal(refused.isError, true, 'a Session that is not the bound Domain Lead is refused')
  assert.match(refused.text, /Only the Domain Lead bound to a Workspace/i)
  assert.equal(
    controller.session.snapshotEvents().length,
    before,
    'the refused handoff queued no controller message',
  )
  assert.equal(
    (await callTool(ctx, agent, PORTFOLIO_TOOL, { action: 'dispatch_options' })).isError,
    true,
    'an ordinary Session still cannot use the controller-only dispatch tool',
  )
})
