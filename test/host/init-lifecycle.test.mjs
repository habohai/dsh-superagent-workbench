import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
  createWorkbenchWorkspace,
  snapshotDirectory,
} from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const INIT_TOOL = 'superagent_init'

let host
let ctx
let pluginModule
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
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
  ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function newAgent(sessionId, cwd, meta = {}) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd, ...meta },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

async function createSharedContextOperations() {
  const [{ createContextOperations }, { createWorkspaceOperations }, { WorkspaceStore }] = await Promise.all([
    import(pathToFileURL(join(host.workspace, 'lib', 'context-operations.js')).href),
    import(pathToFileURL(join(host.workspace, 'lib', 'workspace-operations.js')).href),
    import(pathToFileURL(join(host.workspace, 'lib', 'workspace-store.js')).href),
  ])
  const store = new WorkspaceStore()
  return createContextOperations(createWorkspaceOperations(ctx, store))
}

async function createWorkspace(label, title = `${label} workbench`) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const agent = await newAgent(`${label}-main`, base)
  const created = await callPanel(ctx, agent, { action: 'create', path: workspace, title })
  assert.equal(created.ok, true, created.text)
  const root = await realpath(workspace)
  // The initiator is not bound: create binds a fresh Domain Lead Session and
  // queues its handover prompt. Initialization then runs in that Session.
  assert.notEqual(created.value.workspace.planningSessionId, `${label}-main`)
  const planningSessionId = created.value.workspace.planningSessionId
  assert.ok(planningSessionId)
  const mainAgent = ctx.agents.get(planningSessionId)
  assert.ok(mainAgent, 'the created Domain Lead is live')
  await waitIdle(mainAgent)
  return { workspace: root, agent, base, mainAgent, planningSessionId }
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

function promptTexts(agent) {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message')
    .map(event => event.data.content.map(block => block.text ?? '').join(''))
}

test('panel initialization status starts unshown, claims the prompt once, and rejects a missing range', async () => {
  const { workspace, agent } = await createWorkspace('init-panel-status')

  const status = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
  assert.equal(status.ok, true, status.text)
  assert.equal(status.value.found, true)
  assert.equal(status.value.workspace.root, workspace)
  assert.equal(status.value.init.autoPrompt, true)
  assert.equal(status.value.init.promptShown, false)
  assert.equal(status.value.init.range, undefined)
  assert.equal(status.value.init.eligible, true)

  const claimed = await callPanel(ctx, agent, { action: 'init-claim', path: workspace })
  assert.equal(claimed.ok, true, claimed.text)
  assert.equal(claimed.value.claimed, true)
  assert.equal(claimed.value.init.promptShown, true)
  assert.equal(claimed.value.init.autoPrompt, false)

  const second = await callPanel(ctx, agent, { action: 'init-claim', path: workspace })
  assert.equal(second.ok, true, second.text)
  assert.equal(second.value.claimed, false)

  const afterClaim = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
  assert.equal(afterClaim.value.init.autoPrompt, false, 'shown once and never auto-prompted again')

  const missingRange = await callPanel(ctx, agent, { action: 'init-select', path: workspace })
  assert.equal(missingRange.ok, false)
  assert.match(missingRange.text, /range/i)

  const sourceOnRange1 = await callPanel(ctx, agent, {
    action: 'init-select',
    path: workspace,
    range: 1,
    requirementSource: 'not allowed',
  })
  assert.equal(sourceOnRange1.ok, false)
  assert.match(sourceOnRange1.text, /requirement/i)
})

test('panel selection records all four fixed ranges, sends the fixed prompt for 1-3, and keeps range 4 side-effect free', async () => {
  for (const range of [1, 2, 3]) {
    const { workspace, agent, mainAgent, planningSessionId } = await createWorkspace(`init-range-${range}`)
    const selected = await callPanel(ctx, agent, {
      action: 'init-select',
      path: workspace,
      range,
      ...(range === 2 ? { requirementSource: 'https://example.invalid/source' } : {}),
    })
    assert.equal(selected.ok, true, selected.text)
    assert.equal(selected.value.range, range)
    assert.equal(selected.value.prompted, true)
    assert.equal(selected.value.planningSessionId, planningSessionId, 'the auto-bound Domain Lead is reused')
    assert.equal(selected.value.init.range, range)
    assert.equal(selected.value.init.promptShown, true)
    assert.match(selected.value.selectedAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(selected.value.init.selectedAt, selected.value.selectedAt)
    if (range === 2) {
      assert.equal(selected.value.init.requirementSource, 'https://example.invalid/source')
    } else {
      assert.equal(selected.value.init.requirementSource, undefined)
    }

    await waitIdle(mainAgent)
    const prompts = promptTexts(mainAgent)
    const fixed = prompts.find(text => text.includes('Superagent Workbench initialization is ready.'))
    assert.ok(fixed, `range ${range} sent the fixed initialization prompt`)
    assert.match(fixed, new RegExp(`Selected initialization range: ${range}`))
    assert.match(fixed, new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(fixed, /workspace-init/)
    if (range === 2) assert.match(fixed, /https:\/\/example\.invalid\/source/)
    assert.equal(
      await pathExists(join(workspace, 'docs', 'notes', 'context.md')),
      false,
      'T05 does not execute initialization content or write context records',
    )
  }

  const { workspace, agent, mainAgent, planningSessionId } = await createWorkspace('init-range-4')
  const before = await snapshotDirectory(workspace)
  const beforeEvents = mainAgent.session.snapshotEvents().length
  const selected = await callPanel(ctx, agent, {
    action: 'init-select',
    path: workspace,
    range: 4,
  })
  assert.equal(selected.ok, true, selected.text)
  assert.equal(selected.value.range, 4)
  assert.equal(selected.value.prompted, false)
  assert.equal(selected.value.planningSessionId, planningSessionId, 'range 4 creates no new Domain Lead')
  assert.equal(selected.value.init.range, 4)
  assert.equal(selected.value.init.promptShown, true)
  assert.deepEqual(await snapshotDirectory(workspace), before, 'range 4 changes no Workspace file')
  assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), false)
  await waitIdle(mainAgent)
  assert.equal(
    mainAgent.session.snapshotEvents().slice(beforeEvents).some(event => event.type === 'user/message'),
    false,
    'range 4 sends no initialization prompt',
  )

  const unboundBase = await freshDir('init-range-4-unbound')
  const unboundPath = join(unboundBase, 'old-workspace')
  await createWorkbenchWorkspace(unboundPath, { title: 'Unbound For Range 4', v2: true })
  const unboundRoot = await realpath(unboundPath)
  const unboundAgent = await newAgent('init-range-4-unbound-agent', unboundBase)
  const imported = await callTool(ctx, unboundAgent, WORKSPACE_TOOL, { action: 'import', path: unboundPath })
  assert.equal(imported.isError, false, imported.text)
  const reusedLeadId = imported.result.value.workspace.planningSessionId
  assert.ok(reusedLeadId, 'reusing a v2 Workspace binds a new Domain Lead automatically')
  const sessionsBefore = ctx.agents.list().length
  const unboundSelected = await callPanel(ctx, unboundAgent, {
    action: 'init-select',
    path: unboundRoot,
    range: 4,
  })
  assert.equal(unboundSelected.ok, true, unboundSelected.text)
  assert.equal(unboundSelected.value.prompted, false)
  assert.equal(unboundSelected.value.planningSessionId, reusedLeadId, 'range 4 creates no Domain Lead')
  assert.equal(ctx.agents.list().length, sessionsBefore, 'range 4 creates no Session')
  const unboundStatus = await callPanel(ctx, unboundAgent, { action: 'init-status', path: unboundRoot })
  assert.equal(unboundStatus.value.workspace.planningSessionId, reusedLeadId)
  assert.equal(unboundStatus.value.init.range, 4)
})

test('imported and discovered Workspaces are not auto-prompt eligible while plugin-created ones are', async () => {
  const base = await freshDir('init-eligibility')
  const oldPath = join(base, 'old-workspace')
  await createWorkbenchWorkspace(oldPath, { title: 'Old Workspace', v2: true })
  const oldRoot = await realpath(oldPath)
  const agent = await newAgent('init-eligibility-agent', base)

  const imported = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'import', path: oldPath })
  assert.equal(imported.isError, false, imported.text)
  const importedLeadId = imported.result.value.workspace.planningSessionId
  assert.ok(importedLeadId, 'reuse binds a Domain Lead automatically')
  const importedStatus = await callPanel(ctx, agent, { action: 'init-status', path: oldRoot })
  assert.equal(importedStatus.ok, true, importedStatus.text)
  assert.equal(importedStatus.value.workspace.planningSessionId, importedLeadId)
  assert.equal(importedStatus.value.init.eligible, false)
  assert.equal(importedStatus.value.init.autoPrompt, false)

  // `enter` remains the explicit binding action for a Workspace nobody owns
  // yet, so it uses a separate layout instead of the already-bound import.
  const enterPath = join(base, 'entered-workspace')
  await createWorkbenchWorkspace(enterPath, { title: 'Entered Workspace', v2: true })
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: enterPath })
  assert.equal(entered.isError, false, entered.text)
  const enteredStatus = await callPanel(ctx, agent, { action: 'init-status' })
  assert.equal(enteredStatus.ok, true, enteredStatus.text)
  assert.equal(enteredStatus.value.init.autoPrompt, false)

  const createdPath = join(base, 'new-workspace')
  const createdAgent = await newAgent('init-eligibility-new-agent', base)
  const created = await callPanel(ctx, createdAgent, { action: 'create', path: createdPath })
  assert.equal(created.ok, true, created.text)
  assert.notEqual(created.value.workspace.planningSessionId, 'init-eligibility-new-agent')
  const createdRoot = await realpath(createdPath)
  const createdStatus = await callPanel(ctx, createdAgent, { action: 'init-status', path: createdRoot })
  assert.equal(createdStatus.value.init.eligible, true)
  assert.equal(createdStatus.value.init.autoPrompt, true)
})

test('the Agent workspace create tool binds a new Domain Lead and leaves initialization to that Session', async () => {
  const base = await freshDir('init-agent-create')
  const ownerPath = join(base, 'owner-workspace')
  await createWorkbenchWorkspace(ownerPath, { title: 'Owner Workspace' })
  const ownerRoot = await realpath(ownerPath)
  const workspace = join(base, 'created-in-tool')
  const agent = await newAgent('init-agent-create-main', base)
  // Only a bound Domain Lead still sees the Agent workspace tool. Bind the
  // caller to an unrelated Workspace so it can create this one; creating it
  // must not rebind the caller and must mint a fresh Domain Lead.
  const entered = await callPanel(ctx, agent, { action: 'enter', path: ownerRoot })
  assert.equal(entered.ok, true, entered.text)
  await waitIdle(agent)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(request)
    return { answers: [{ id: 'workspace-init-range', selected: ['1. AGENTS basic info only'] }] }
  })
  try {
    const created = await callTool(ctx, agent, WORKSPACE_TOOL, {
      action: 'create',
      path: workspace,
      title: 'Created In Tool',
    })
    assert.equal(created.isError, false, created.text)
    assert.match(created.text, /Created Workspace Created In Tool/)
    assert.match(created.text, /Bound new Domain Lead/)
    assert.equal(questions.length, 0, 'the create caller is not the Domain Lead, so it asks no initialization question')

    const root = await realpath(workspace)
    assert.equal(ctx.workingDirectory.get(agent.session), ownerRoot, 'the create caller keeps its cwd')
    const leadId = created.result.value.workspace.planningSessionId
    assert.ok(leadId)
    assert.notEqual(leadId, 'init-agent-create-main')
    const lead = ctx.agents.get(leadId)
    assert.ok(lead, 'the created Domain Lead is live')
    await waitIdle(lead)
    const handover = promptTexts(lead).find(text => text.includes('SUPERAGENT_DOMAIN_LEAD_HANDOVER'))
    assert.ok(handover, 'the new Domain Lead received the handover prompt')
    assert.match(handover, /initialization eligible/)
    assert.match(handover, /superagent_init/)

    const status = await callPanel(ctx, agent, { action: 'init-status', path: root })
    assert.equal(status.ok, true, status.text)
    assert.equal(status.value.init.range, undefined, 'the create action selects no initialization range')
    assert.equal(status.value.init.promptShown, false)
    assert.equal(status.value.init.autoPrompt, true)
  } finally {
    off()
  }
})

test('the workspace-init skill is registered for both model and user invocation', async () => {
  const agent = await newAgent('init-skill-agent', await freshDir('init-skill'))
  const listed = await ctx.skills.list({ scope: agent })
  const summary = listed.find(skill => skill.name === 'workspace-init')
  assert.ok(summary, 'workspace-init is in the skill catalog')
  const skill = await ctx.skills.get('workspace-init', { scope: agent })
  assert.ok(skill)
  assert.equal(skill.invocation.userInvocable, true)
  assert.equal(skill.invocation.modelInvocable, true)
  assert.match(skill.content, /superagent_init/)
  assert.match(skill.content, /workspace-init/)
  const loaded = await callTool(ctx, agent, 'skill', { name: 'workspace-init' })
  assert.equal(loaded.isError, false, loaded.text)
  assert.match(loaded.text, /superagent_init/)
})

test('the Agent tool asks the fixed range and requirement-source questions and continues the skill', async () => {
  const { workspace, agent, mainAgent } = await createWorkspace('init-agent-tool')
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(request)
    if (request.questions[0].id === 'workspace-init-range') {
      return { answers: [{ id: 'workspace-init-range', selected: ['2. Basic info + PRD/design draft'] }] }
    }
    return { answers: [{ id: 'workspace-init-requirement-source', selected: [], custom: 'design doc link' }] }
  })
  try {
    const result = await callTool(ctx, mainAgent, INIT_TOOL, { action: 'prepare' })
    assert.equal(result.isError, false, result.text)
    assert.match(result.text, /Initialization range 2 \(Basic info \+ PRD\/design draft\) is selected/)
    assert.match(result.text, /Selected initialization range: 2/)
    assert.match(result.text, /Requirement source: design doc link/)
    assert.match(result.text, /design doc link/)
    assert.match(result.text, /workspace-init/)

    assert.equal(questions.length, 2)
    assert.equal(questions[0].questions.length, 1)
    const rangeQuestion = questions[0].questions[0]
    assert.equal(rangeQuestion.id, 'workspace-init-range')
    assert.equal(rangeQuestion.options.length, 4)
    assert.deepEqual(
      rangeQuestion.options.map(option => option.label),
      [
        '1. AGENTS basic info only',
        '2. Basic info + PRD/design draft',
        '3. Reconnaissance / current-state notes only',
        '4. No initialization',
      ],
    )
    assert.equal(rangeQuestion.options.some(option => /Recommended/i.test(option.label)), false)
    assert.equal(rangeQuestion.multiSelect, undefined)
    assert.equal(questions[1].questions[0].id, 'workspace-init-requirement-source')

    const listed = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
    assert.equal(listed.value.init.range, 2)
    assert.equal(listed.value.init.requirementSource, 'design doc link')
    assert.equal(listed.value.init.promptShown, true)
  } finally {
    off()
  }

  const inspected = await callTool(ctx, mainAgent, INIT_TOOL, { action: 'status' })
  assert.equal(inspected.isError, false, inspected.text)
  assert.match(inspected.text, /Initialization range 2/)
  assert.match(inspected.text, /Requirement source: design doc link/)

  const questionsBefore = questions.length
  const again = await callTool(ctx, mainAgent, INIT_TOOL, { action: 'prepare' })
  assert.equal(again.isError, false, again.text)
  assert.equal(questions.length, questionsBefore, 'an existing selection is executed without asking again')
  assert.match(again.text, /Selected initialization range: 2/)
})

test('Agent-tool skip and timeout mark the prompt shown without selecting a range', async () => {
  const { workspace, agent, mainAgent } = await createWorkspace('init-agent-skip')
  let off = ctx.on('user-questions/request', async (request) => ({
    answers: [{ id: request.questions[0].id, selected: [] }],
  }))
  try {
    const skipped = await callTool(ctx, mainAgent, INIT_TOOL, { action: 'prepare' })
    assert.equal(skipped.isError, false, skipped.text)
    assert.match(skipped.text, /skipped or timed out/i)
    const status = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
    assert.equal(status.value.init.promptShown, true)
    assert.equal(status.value.init.range, undefined)
    assert.equal(status.value.init.autoPrompt, false)
  } finally {
    off()
  }

  const { workspace: timeoutWorkspace, agent: timeoutAgent, mainAgent: timeoutMain } = await createWorkspace('init-agent-timeout')
  const { UserQuestionError } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-user-questions', 'lib', 'index.js')).href
  )
  off = ctx.on('user-questions/request', async () => {
    throw new UserQuestionError('timed out', 'ASK_TIMED_OUT')
  })
  try {
    const timedOut = await callTool(ctx, timeoutMain, INIT_TOOL, { action: 'prepare' })
    assert.equal(timedOut.isError, false, timedOut.text)
    assert.match(timedOut.text, /skipped or timed out/i)
    const status = await callPanel(ctx, timeoutAgent, { action: 'init-status', path: timeoutWorkspace })
    assert.equal(status.value.init.promptShown, true)
    assert.equal(status.value.init.range, undefined)
  } finally {
    off()
  }
})

test('panel initialization creates or reuses the bound Domain Lead and sends the prompt', async () => {
  const base = await freshDir('init-main-session')
  const oldPath = join(base, 'imported-workspace')
  await createWorkbenchWorkspace(oldPath, { title: 'Imported For Init', v2: true })
  const root = await realpath(oldPath)
  const panelAgent = await newAgent('init-panel-session', base)

  const imported = await callTool(ctx, panelAgent, WORKSPACE_TOOL, { action: 'import', path: oldPath })
  assert.equal(imported.isError, false, imported.text)

  const questions = []
  const off = ctx.on('user-questions/request', async () => {
    questions.push(1)
    return { answers: [] }
  })
  try {
    const first = await callPanel(ctx, panelAgent, {
      action: 'init-select',
      path: root,
      range: 1,
    })
    assert.equal(first.ok, true, first.text)
    assert.equal(first.value.prompted, true)
    assert.ok(first.value.planningSessionId)
    assert.notEqual(first.value.planningSessionId, 'init-panel-session', 'a new Domain Lead is created when none is bound')
    const mainAgent = ctx.agents.get(first.value.planningSessionId)
    assert.ok(mainAgent, 'the created Domain Lead is live')
    assert.equal(ctx.workingDirectory.get(mainAgent.session), root, 'the created Domain Lead starts in the Workspace')
    const createdPluginTools = ctx.tools.getAll(mainAgent)
      .map(tool => tool.name)
      .filter(name => name.startsWith('superagent_'))
    assert.equal(createdPluginTools.length, 16, 'panel initialization applies the Domain Lead tool policy to its new Session')
    for (const hidden of ['superagent_portfolio', 'superagent_run', 'superagent_worker']) {
      assert.equal(createdPluginTools.includes(hidden), false, `the new Domain Lead does not see ${hidden}`)
    }
    const briefInjected = mainAgent.session.snapshotEvents().some(event => (
      event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(message => (
        message.source.kind === 'superagent-context-brief'
        && message.source.workspaceRoot === root
      ))
    ))
    assert.equal(briefInjected, true, 'the newly bound Domain Lead receives the T04 context brief')
    await waitIdle(mainAgent)
    assert.ok(
      promptTexts(mainAgent).some(text => text.includes('Selected initialization range: 1')),
      'the created Domain Lead received the fixed initialization prompt',
    )
    assert.equal(questions.length, 0, 'the panel path never asks Agent questions')

    const status = await callPanel(ctx, panelAgent, { action: 'init-status', path: root })
    assert.equal(status.value.workspace.planningSessionId, first.value.planningSessionId)

    const second = await callPanel(ctx, panelAgent, {
      action: 'init-select',
      path: root,
      range: 2,
      requirementSource: 'panel source',
    })
    assert.equal(second.ok, true, second.text)
    assert.equal(second.value.planningSessionId, first.value.planningSessionId, 'the bound Domain Lead is reused')
    await waitIdle(mainAgent)
    assert.ok(
      promptTexts(mainAgent).some(text => text.includes('Requirement source: panel source')),
      'the reused Domain Lead received the fixed initialization prompt',
    )
    assert.equal(questions.length, 0)
  } finally {
    off()
  }
})

test('initialization state and the latest initialization context record are compared and conflicts keep file facts', async () => {
  const { workspace, agent, mainAgent } = await createWorkspace('init-consistency')
  const selected = await callPanel(ctx, agent, {
    action: 'init-select',
    path: workspace,
    range: 2,
    requirementSource: 'first source',
  })
  assert.equal(selected.ok, true, selected.text)
  await waitIdle(mainAgent)

  const now = new Date()
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const appended = await callTool(ctx, mainAgent, 'superagent_context', {
    id: 'init-2026-12-15-001',
    date,
    author: 'workspace-init',
    origin: 'human-confirmed',
    status: 'confirmed',
    scope: [{ kind: 'doc', value: 'docs/notes/context.md' }],
    statement: 'Workspace initialization (range 2).\nRequirement source: first source',
    links: ['docs/prd.md'],
  })
  assert.equal(appended.isError, false, appended.text)

  const consistent = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
  assert.equal(consistent.ok, true, consistent.text)
  assert.equal(consistent.value.init.range, 2)
  assert.equal(consistent.value.init.requirementSource, 'first source')
  assert.equal(consistent.value.init.conflict, undefined)
  assert.equal(consistent.value.init.source, 'file')

  const reinitialize = await callPanel(ctx, agent, {
    action: 'init-select',
    path: workspace,
    range: 3,
  })
  assert.equal(reinitialize.ok, true, reinitialize.text)
  await waitIdle(mainAgent)

  const conflicted = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
  assert.equal(conflicted.ok, true, conflicted.text)
  assert.ok(conflicted.value.init.conflict, 'a mismatch with the latest context record is reported')
  assert.match(conflicted.value.init.conflict.message, /conflict|authoritative/i)
  assert.ok(conflicted.value.init.conflict.fields.includes('range'))
  assert.equal(conflicted.value.init.range, 2, 'the Workspace file is authoritative for the displayed range')
  assert.equal(conflicted.value.init.requirementSource, 'first source')
  assert.equal(conflicted.value.init.state.lastRange, 3, 'plugin state is not silently overwritten')
  assert.equal(conflicted.value.init.selection.range, 3, 'the latest user selection is reported separately')
})

test('re-initialization executes the latest user selection while status keeps file facts and conflict', async () => {
  const { workspace, agent, mainAgent } = await createWorkspace('init-reinit-latest')
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(request)
    return { answers: request.questions.map(question => ({ id: question.id, selected: [] })) }
  })
  try {
    assert.equal(typeof pluginModule.initializationStatement, 'function')
    assert.equal(typeof pluginModule.parseInitializationStatement, 'function')
    assert.equal(typeof pluginModule.appendInitializationRecord, 'function')

    const first = await callPanel(ctx, agent, { action: 'init-select', path: workspace, range: 1 })
    assert.equal(first.ok, true, first.text)
    await waitIdle(mainAgent)
    const selectedDate = new Date(first.value.selectedAt)
    const date = `${selectedDate.getFullYear()}-${String(selectedDate.getMonth() + 1).padStart(2, '0')}-${String(selectedDate.getDate()).padStart(2, '0')}`

    const contextOperations = await createSharedContextOperations()
    const recordA = await pluginModule.appendInitializationRecord(contextOperations, {
      agent: mainAgent,
      id: 'init-reinit-a',
      date,
      range: 1,
      scope: [{ kind: 'doc', value: 'AGENTS.md' }],
      links: ['AGENTS.md'],
      details: 'Completed range 1.',
    })
    assert.equal(recordA.record.author, 'workspace-init')
    assert.equal(recordA.record.origin, 'human-confirmed')
    assert.equal(recordA.record.status, 'confirmed')
    assert.equal(
      recordA.record.statement,
      'Workspace initialization (range 1).\nRequirement source: 待补\nCompleted range 1.',
    )
    assert.deepEqual(
      pluginModule.parseInitializationStatement(recordA.record.statement),
      { range: 1 },
    )

    const stranger = await newAgent('init-reinit-stranger', workspace)
    await assert.rejects(
      async () => await pluginModule.appendInitializationRecord(contextOperations, {
        agent: stranger,
        id: 'init-reinit-stranger-record',
        date,
        range: 2,
        requirementSource: 'nope',
        scope: [{ kind: 'doc', value: 'AGENTS.md' }],
      }),
      /not-main-session/i,
      'the shared writer preserves T03 Domain Lead authority',
    )
    await assert.rejects(
      async () => await pluginModule.appendInitializationRecord(contextOperations, {
        agent: mainAgent,
        id: 'init-reinit-range4',
        date,
        range: 4,
        scope: [{ kind: 'doc', value: 'AGENTS.md' }],
      }),
      /range 4/i,
    )

    const afterA = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
    assert.equal(afterA.ok, true, afterA.text)
    assert.equal(afterA.value.init.range, 1)
    assert.equal(afterA.value.init.source, 'file')
    assert.equal(afterA.value.init.conflict, undefined)
    assert.equal(afterA.value.init.selection.range, 1)

    const questionsBeforeA = questions.length
    const manualA = await callTool(ctx, mainAgent, INIT_TOOL, { action: 'prepare' })
    assert.equal(manualA.isError, false, manualA.text)
    assert.match(manualA.text, /Selected initialization range: 1/)
    assert.equal(questions.length, questionsBeforeA, 'an existing selection executes without asking again')

    const reselect = await callPanel(ctx, agent, {
      action: 'init-select',
      path: workspace,
      range: 2,
      requirementSource: 'source B',
    })
    assert.equal(reselect.ok, true, reselect.text)
    assert.equal(reselect.value.prompted, true)
    await waitIdle(mainAgent)

    const conflicted = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
    assert.equal(conflicted.ok, true, conflicted.text)
    assert.equal(conflicted.value.init.range, 1, 'status still reports the completed file record')
    assert.equal(conflicted.value.init.file.range, 1)
    assert.equal(conflicted.value.init.selection.range, 2)
    assert.equal(conflicted.value.init.selection.requirementSource, 'source B')
    assert.equal(conflicted.value.init.state.lastRange, 2)
    assert.ok(conflicted.value.init.conflict)
    assert.ok(conflicted.value.init.conflict.fields.includes('range'))
    assert.ok(conflicted.value.init.conflict.fields.includes('requirementSource'))

    const questionsBeforeB = questions.length
    const manualB = await callTool(ctx, mainAgent, INIT_TOOL, { action: 'prepare' })
    assert.equal(manualB.isError, false, manualB.text)
    assert.match(manualB.text, /Initialization range 2 \(Basic info \+ PRD\/design draft\) is selected/)
    assert.match(manualB.text, /Selected initialization range: 2/)
    assert.match(manualB.text, /Requirement source: source B/)
    assert.match(manualB.text, /conflict|authoritative/i)
    assert.equal(questions.length, questionsBeforeB, 'prepare does not ask again for a stored selection')

    assert.ok(
      promptTexts(mainAgent).some(text => (
        text.includes('Selected initialization range: 2')
        && text.includes('Requirement source: source B')
      )),
      'the panel prompt sent for the re-selection uses range B and its source',
    )

    const statusTool = await callTool(ctx, mainAgent, INIT_TOOL, { action: 'status' })
    assert.equal(statusTool.isError, false, statusTool.text)
    assert.match(statusTool.text, /Initialization range 1/)
    assert.match(statusTool.text, /Latest user selection: range 2/)
    assert.match(statusTool.text, /source B/)

    const finalStatus = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
    assert.equal(finalStatus.value.init.range, 1)
    assert.equal(finalStatus.value.init.selection.range, 2)
  } finally {
    off()
  }
})

test('unexpected user-question failures surface while close and timeout remain normal skips', async () => {
  const { workspace, agent, mainAgent } = await createWorkspace('init-question-errors')
  const { UserQuestionError } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-user-questions', 'lib', 'index.js')).href
  )
  let off = ctx.on('user-questions/request', async () => {
    throw new UserQuestionError('question UI failed to render', 'PROVIDER_ERROR')
  })
  try {
    const failed = await callTool(ctx, mainAgent, INIT_TOOL, { action: 'prepare' })
    assert.equal(failed.isError, true, 'a broken question provider is not a silent skip')
    assert.match(failed.text, /question UI failed to render/)
    const status = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
    assert.equal(status.value.init.range, undefined)
  } finally {
    off()
  }

  const noProvider = await callTool(ctx, mainAgent, INIT_TOOL, { action: 'prepare' })
  assert.equal(noProvider.isError, true, 'a missing question answerer is reported')
  assert.match(noProvider.text, /answerer/i)

  for (const code of ['ASK_CANCELLED', 'ASK_TIMED_OUT']) {
    off = ctx.on('user-questions/request', async () => {
      throw new UserQuestionError(`normal no-answer: ${code}`, code)
    })
    try {
      const skipped = await callTool(ctx, mainAgent, INIT_TOOL, { action: 'prepare' })
      assert.equal(skipped.isError, false, skipped.text)
      assert.match(skipped.text, /skipped or timed out/i)
    } finally {
      off()
    }
  }

  const finalStatus = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
  assert.equal(finalStatus.value.init.range, undefined)
  assert.equal(finalStatus.value.init.promptShown, true)
})

test('Workers cannot use initialization tools or panel selection', async () => {
  const { workspace } = await createWorkspace('init-worker')
  const base = await freshDir('init-worker-agent')
  const worker = await newAgent('init-worker-agent', base, { origin: 'subagent' })
  const tool = ctx.tools.getAll(worker).some(entry => entry.name === INIT_TOOL)
  assert.equal(tool, false, 'Worker tool visibility excludes superagent_init')
  const result = await callTool(ctx, worker, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(result.isError, true)
  const panel = await callPanel(ctx, worker, { action: 'init-select', path: workspace, range: 1 })
  assert.equal(panel.ok, false)
  assert.match(panel.text, /Worker|subagent/i)
})
