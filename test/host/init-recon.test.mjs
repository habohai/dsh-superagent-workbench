import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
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
const CONTEXT_TOOL = 'superagent_context'

let host
let ctx
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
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

async function createWorkspace(label, title = `${label} workbench`) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const initiator = await newAgent(`${label}-main`, base)
  const created = await callPanel(ctx, initiator, { action: 'create', path: workspace, title })
  assert.equal(created.ok, true, created.text)
  // The initiator is not bound: create bound a fresh Domain Lead, which is
  // the Session that runs initialization from now on.
  const planningSessionId = created.value.workspace.planningSessionId
  assert.ok(planningSessionId)
  assert.notEqual(planningSessionId, `${label}-main`)
  const agent = ctx.agents.get(planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  return { workspace: await realpath(workspace), agent, initiator, planningSessionId, base }
}

function localDate(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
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

function recordIds(ledger) {
  return [...ledger.matchAll(/^<!-- superagent:context-record (.+?) -->$/gmu)].map(match => match[1])
}

function askRange(questions, rangeLabel) {
  return ctx.on('user-questions/request', async (request) => {
    for (const question of request.questions) questions.push(question.id)
    return {
      answers: request.questions.map(question => (
        question.id === 'workspace-init-range'
          ? { id: question.id, selected: [rangeLabel] }
          : { id: question.id, selected: [] }
      )),
    }
  })
}

test('Agent-initiated range 3 reconnaissance writes only a dated current-state note and an initialization record', async () => {
  const { workspace, agent } = await createWorkspace('recon-agent')
  const questions = []
  const off = askRange(questions, '3. Reconnaissance / current-state notes only')
  try {
    const before = await snapshotDirectory(workspace)
    const prepared = await callTool(ctx, agent, INIT_TOOL, { action: 'prepare' })
    assert.equal(prepared.isError, false, prepared.text)
    assert.match(prepared.text, /Initialization range 3 \(Reconnaissance \/ current-state notes only\) is selected/)
    assert.match(prepared.text, /Selected initialization range: 3/)
    assert.match(prepared.text, /superagent_init/)
    assert.match(prepared.text, /recon/i)
    assert.deepEqual(questions, ['workspace-init-range'], 'range 3 asks only the fixed range question')

    const preparedFiles = await snapshotDirectory(workspace)
    assert.deepEqual(preparedFiles, before, 'selecting range 3 changes no Workspace file')

    const recon = await callTool(ctx, agent, INIT_TOOL, { action: 'recon' })
    assert.equal(recon.isError, false, recon.text)
    assert.match(recon.text, /reconnaissance/i)
    assert.deepEqual(questions, ['workspace-init-range'], 'reconnaissance asks no further questions')

    const after = await snapshotDirectory(workspace)
    assert.equal(after['AGENTS.md'], before['AGENTS.md'], 'AGENTS.md stays untouched')
    assert.equal(await pathExists(join(workspace, 'docs', 'prd.md')), false, 'range 3 creates no PRD')
    assert.equal(await pathExists(join(workspace, 'docs', 'design.md')), false, 'range 3 creates no design')

    const date = localDate()
    const noteName = `${date}-current-state.md`
    const added = Object.keys(after).filter(key => !(key in before)).sort()
    assert.deepEqual(
      added,
      ['docs/notes/', `docs/notes/${noteName}`, 'docs/notes/context.md'].sort(),
      'only the note, its directory, and the context ledger are created',
    )

    const note = after[`docs/notes/${noteName}`]
    assert.match(note, /agent-inferred/i, 'the note marks its findings as agent-inferred')
    assert.match(note, /not (?:a )?confirmed decision/i, 'the note denies confirmed-decision semantics')
    assert.match(note, /docs\/prd\.md|docs\/design\.md/, 'the note analyzes missing docs')
    assert.match(note, /proto\.link|test\.env\.front/, 'the note analyzes unfilled AGENTS slots')
    assert.match(note, /Unknown items/i, 'the note carries an unknown-items analysis')

    const ledger = after['docs/notes/context.md']
    const ids = recordIds(ledger)
    assert.equal(ids.length, 1, 'only the initialization record is appended')
    assert.match(ids[0], /^init-range3-\d{4}-\d{2}-\d{2}(?:-\d+)?$/)
    assert.match(ledger, /- \*\*Author\*\*: workspace-init/)
    assert.match(ledger, /- \*\*Origin\*\*: human-confirmed/)
    assert.match(ledger, /- \*\*Status\*\*: confirmed/)
    assert.match(ledger, /- \*\*Statement\*\*: Workspace initialization \(range 3\)\./)
    assert.match(ledger, /Requirement source: 待补/)
    assert.ok(ledger.includes(`  - doc: docs/notes/${noteName}`), 'the note is the impact scope')
    assert.ok(ledger.includes(`  - docs/notes/${noteName}`), 'the note path is linked from the record')
    assert.equal(ledger.includes('proto.link'), false, 'finding details are not confirmed into the ledger')

    const attempted = await callTool(ctx, agent, CONTEXT_TOOL, {
      id: 'finding-must-stay-inferred',
      date,
      author: 'agent',
      origin: 'agent-inferred',
      status: 'confirmed',
      scope: [{ kind: 'doc', value: `docs/notes/${noteName}` }],
      statement: 'A reconnaissance finding must not become a confirmed decision.',
    })
    assert.equal(attempted.isError, true, 'an agent-inferred finding still cannot be confirmed')
    assert.equal(
      await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8'),
      ledger,
      'the rejected finding leaves the ledger unchanged',
    )

    const status = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
    assert.equal(status.ok, true, status.text)
    assert.equal(status.value.init.range, 3)
    assert.equal(status.value.init.source, 'file')
    assert.equal(status.value.init.pendingRecord, false)
    assert.equal(status.value.init.conflict, undefined)
    assert.equal(status.value.init.file.recordId, ids[0])
  } finally {
    off()
  }
})

test('the panel range 3 path sends the fixed instruction and runs the same reconnaissance without questions', async () => {
  const { workspace, agent } = await createWorkspace('recon-panel')
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    for (const question of request.questions) questions.push(question.id)
    return { answers: request.questions.map(question => ({ id: question.id, selected: [] })) }
  })
  try {
    const selected = await callPanel(ctx, agent, { action: 'init-select', path: workspace, range: 3 })
    assert.equal(selected.ok, true, selected.text)
    assert.equal(selected.value.prompted, true)
    await waitIdle(agent)
    const prompt = promptTexts(agent).find(text => text.includes('Selected initialization range: 3'))
    assert.ok(prompt, 'the panel sends the fixed range 3 prompt')
    assert.match(prompt, /superagent_init/)
    assert.match(prompt, /recon/i)
    assert.equal(questions.length, 0, 'the panel path asks no Agent questions')

    const prepared = await callTool(ctx, agent, INIT_TOOL, { action: 'prepare' })
    assert.equal(prepared.isError, false, prepared.text)
    assert.match(prepared.text, /Selected initialization range: 3/)
    assert.match(prepared.text, /recon/i)
    assert.equal(questions.length, 0, 'an existing panel selection is not asked again')

    const recon = await callTool(ctx, agent, INIT_TOOL, { action: 'recon' })
    assert.equal(recon.isError, false, recon.text)
    assert.equal(questions.length, 0)
    const date = localDate()
    assert.equal(await pathExists(join(workspace, 'docs', 'notes', `${date}-current-state.md`)), true)
    assert.equal(await pathExists(join(workspace, 'docs', 'prd.md')), false)
    assert.equal(await pathExists(join(workspace, 'docs', 'design.md')), false)
    const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
    assert.equal(recordIds(ledger).length, 1)
    assert.match(ledger, /Requirement source: 待补/)
  } finally {
    off()
  }
})

test('the Agent workspace create path for range 3 continues through the same reconnaissance', async () => {
  const base = await freshDir('recon-agent-create')
  const workspace = join(base, 'created-recon')
  const agent = await newAgent('recon-agent-create-main', base)
  const questions = []
  const off = askRange(questions, '3. Reconnaissance / current-state notes only')
  try {
    const created = await callTool(ctx, agent, WORKSPACE_TOOL, {
      action: 'create',
      path: workspace,
      title: 'Agent Created Recon',
    })
    assert.equal(created.isError, false, created.text)
    const leadId = created.result.value.workspace.planningSessionId
    assert.ok(leadId)
    assert.notEqual(leadId, 'recon-agent-create-main')
    const lead = ctx.agents.get(leadId)
    assert.ok(lead, 'the created Domain Lead is live')
    await waitIdle(lead)

    const prepared = await callTool(ctx, lead, INIT_TOOL, { action: 'prepare' })
    assert.equal(prepared.isError, false, prepared.text)
    assert.match(prepared.text, /Selected initialization range: 3/)
    assert.deepEqual(questions, ['workspace-init-range'])

    const recon = await callTool(ctx, lead, INIT_TOOL, { action: 'recon' })
    assert.equal(recon.isError, false, recon.text)
    assert.equal(questions.length, 1)
    const root = await realpath(workspace)
    const date = localDate()
    assert.equal(await pathExists(join(root, 'docs', 'notes', `${date}-current-state.md`)), true)
    assert.equal(await pathExists(join(root, 'docs', 'prd.md')), false)
    assert.equal(await pathExists(join(root, 'docs', 'design.md')), false)
    const ledger = await readFile(join(root, 'docs', 'notes', 'context.md'), 'utf8')
    assert.equal(recordIds(ledger).length, 1)
  } finally {
    off()
  }
})

test('manual /workspace-init loads the skill, asks only the fixed range question, and runs reconnaissance', async () => {
  const { workspace, agent } = await createWorkspace('recon-skill')
  const questions = []
  const off = askRange(questions, '3. Reconnaissance / current-state notes only')
  try {
    const loaded = await callTool(ctx, agent, 'skill', { name: 'workspace-init' })
    assert.equal(loaded.isError, false, loaded.text)
    assert.match(loaded.text, /recon/i)
    assert.match(loaded.text, /superagent_init/)

    const prepared = await callTool(ctx, agent, INIT_TOOL, { action: 'prepare' })
    assert.equal(prepared.isError, false, prepared.text)
    assert.match(prepared.text, /Selected initialization range: 3/)
    assert.deepEqual(questions, ['workspace-init-range'])

    const recon = await callTool(ctx, agent, INIT_TOOL, { action: 'recon' })
    assert.equal(recon.isError, false, recon.text)
    assert.deepEqual(questions, ['workspace-init-range'], 'reconnaissance re-asks nothing')
    const date = localDate()
    assert.equal(await pathExists(join(workspace, 'docs', 'notes', `${date}-current-state.md`)), true)
    const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
    assert.equal(recordIds(ledger).length, 1)
  } finally {
    off()
  }
})

test('range 3 never overwrites an existing current-state note and uses a unique dated filename', async () => {
  const { workspace, agent } = await createWorkspace('recon-no-overwrite')
  const date = localDate()
  const existingName = `${date}-current-state.md`
  const existingContent = '# Human note\n\nDo not overwrite.\n'
  await mkdir(join(workspace, 'docs', 'notes'), { recursive: true })
  await writeFile(join(workspace, 'docs', 'notes', existingName), existingContent, 'utf8')
  const questions = []
  const off = askRange(questions, '3. Reconnaissance / current-state notes only')
  try {
    const selected = await callPanel(ctx, agent, { action: 'init-select', path: workspace, range: 3 })
    assert.equal(selected.ok, true, selected.text)
    await waitIdle(agent)
    const prepared = await callTool(ctx, agent, INIT_TOOL, { action: 'prepare' })
    assert.equal(prepared.isError, false, prepared.text)
    const first = await callTool(ctx, agent, INIT_TOOL, { action: 'recon' })
    assert.equal(first.isError, false, first.text)
    assert.match(first.text, new RegExp(`${date}-current-state-2\\.md`))
    assert.equal(await readFile(join(workspace, 'docs', 'notes', existingName), 'utf8'), existingContent)

    const reselected = await callPanel(ctx, agent, { action: 'init-select', path: workspace, range: 3 })
    assert.equal(reselected.ok, true, reselected.text)
    await waitIdle(agent)
    const preparedAgain = await callTool(ctx, agent, INIT_TOOL, { action: 'prepare' })
    assert.equal(preparedAgain.isError, false, preparedAgain.text)
    const second = await callTool(ctx, agent, INIT_TOOL, { action: 'recon' })
    assert.equal(second.isError, false, second.text)
    assert.match(second.text, new RegExp(`${date}-current-state-3\\.md`))

    const notes = (await readdir(join(workspace, 'docs', 'notes')))
      .filter(name => name.includes('current-state'))
      .sort()
    assert.deepEqual(notes, [
      `${date}-current-state-2.md`,
      `${date}-current-state-3.md`,
      existingName,
    ].sort())
    assert.equal(await readFile(join(workspace, 'docs', 'notes', existingName), 'utf8'), existingContent)
    const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
    const ids = recordIds(ledger)
    assert.equal(ids.length, 2, 're-initialization appends a second range 3 record')
    assert.equal(new Set(ids).size, 2, 'initialization record ids are unique')
    assert.match(ledger, new RegExp(`- \\*\\*Links\\*\\*:[\\s\\S]*docs/notes/${date}-current-state-2\\.md`))
    assert.match(ledger, new RegExp(`- \\*\\*Links\\*\\*:[\\s\\S]*docs/notes/${date}-current-state-3\\.md`))
  } finally {
    off()
  }
})

test('range 3 reconnaissance on an existing imported Workspace preserves its docs, repos, and notes', async () => {
  const base = await freshDir('recon-existing')
  const existingPath = join(base, 'existing-workspace')
  await createWorkbenchWorkspace(existingPath, {
    title: 'Existing Recon',
    v2: true,
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/existing' }],
  })
  const root = await realpath(existingPath)
  const existingAgents = '# Existing Recon\n\n## 产品原型\n\n- 原型：<!-- wb:proto.link --> <!-- TODO -->\n'
  await writeFile(join(root, 'AGENTS.md'), existingAgents, 'utf8')
  await mkdir(join(root, 'docs', 'notes'), { recursive: true })
  await writeFile(join(root, 'docs', 'prd.md'), '# PRD\n\nExisting requirement.\n', 'utf8')
  await writeFile(join(root, 'docs', 'design.md'), '# Design\n\nExisting design.\n', 'utf8')
  await writeFile(join(root, 'docs', 'notes', 'existing.md'), '# Existing note\n', 'utf8')
  const before = await snapshotDirectory(root)
  const initiator = await newAgent('recon-existing-main', base)
  const off = askRange([], '3. Reconnaissance / current-state notes only')
  try {
    const imported = await callTool(ctx, initiator, WORKSPACE_TOOL, { action: 'import', path: existingPath })
    assert.equal(imported.isError, false, imported.text)
    // Reuse binds a fresh Domain Lead automatically; the initiator is not it.
    const planningSessionId = imported.result.value.workspace.planningSessionId
    assert.ok(planningSessionId)
    assert.notEqual(planningSessionId, 'recon-existing-main')
    const agent = ctx.agents.get(planningSessionId)
    assert.ok(agent, 'the created Domain Lead is live')
    await waitIdle(agent)

    const statusBefore = await callPanel(ctx, agent, { action: 'init-status' })
    assert.equal(statusBefore.ok, true, statusBefore.text)
    assert.equal(statusBefore.value.init.eligible, false)
    assert.equal(statusBefore.value.init.autoPrompt, false, 'existing Workspaces never auto-prompt')

    const selected = await callPanel(ctx, agent, { action: 'init-select', path: root, range: 3 })
    assert.equal(selected.ok, true, selected.text)
    await waitIdle(agent)
    const prepared = await callTool(ctx, agent, INIT_TOOL, { action: 'prepare' })
    assert.equal(prepared.isError, false, prepared.text)
    const recon = await callTool(ctx, agent, INIT_TOOL, { action: 'recon' })
    assert.equal(recon.isError, false, recon.text)

    const after = await snapshotDirectory(root)
    for (const [key, value] of Object.entries(before)) {
      if (key.endsWith('/')) continue
      assert.equal(after[key], value, `${key} is preserved`)
    }
    assert.equal(after['AGENTS.md'], existingAgents)
    const date = localDate()
    const noteName = `${date}-current-state.md`
    const addedFiles = Object.keys(after)
      .filter(key => !(key in before) && !key.endsWith('/'))
      .sort()
    assert.deepEqual(addedFiles, [`docs/notes/${noteName}`, 'docs/notes/context.md'].sort())

    const note = after[`docs/notes/${noteName}`]
    assert.match(note, /repo-a/)
    assert.match(note, /feature\/existing/)
    assert.match(note, /docs\/prd\.md/)
    assert.match(note, /docs\/design\.md/)
    assert.match(note, /docs\/notes\/existing\.md/)
    assert.match(note, /proto\.link/)
    assert.match(note, /agent-inferred/i)

    const ledger = after['docs/notes/context.md']
    assert.equal(recordIds(ledger).length, 1)
    assert.ok(ledger.includes(`docs/notes/${noteName}`), 'the record links the new note')
    assert.match(ledger, /Requirement source: 待补/)

    const statusAfter = await callPanel(ctx, agent, { action: 'init-status' })
    assert.equal(statusAfter.ok, true, statusAfter.text)
    assert.equal(statusAfter.value.init.range, 3)
    assert.equal(statusAfter.value.init.source, 'file')
    assert.equal(statusAfter.value.init.conflict, undefined)
  } finally {
    off()
  }
})

test('reconnaissance requires a stored range 3 selection and leaves other ranges unchanged', async () => {
  const { workspace, agent } = await createWorkspace('recon-wrong-range')
  const questions = []
  const off = askRange(questions, '1. AGENTS basic info only')
  try {
    const noSelection = await callTool(ctx, agent, INIT_TOOL, { action: 'recon' })
    assert.equal(noSelection.isError, true)
    assert.match(noSelection.text, /range 3|selection/i)
    assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), false)

    const prepared = await callTool(ctx, agent, INIT_TOOL, { action: 'prepare' })
    assert.equal(prepared.isError, false, prepared.text)
    assert.match(prepared.text, /Selected initialization range: 1/)
    const before = await snapshotDirectory(workspace)
    const wrongRange = await callTool(ctx, agent, INIT_TOOL, { action: 'recon' })
    assert.equal(wrongRange.isError, true)
    assert.match(wrongRange.text, /range 3|selected.*1/i)
    assert.deepEqual(await snapshotDirectory(workspace), before, 'a non-range-3 selection changes nothing')
    assert.equal(await pathExists(join(workspace, 'docs', 'prd.md')), false)
    assert.equal(await pathExists(join(workspace, 'docs', 'design.md')), false)
  } finally {
    off()
  }
})
