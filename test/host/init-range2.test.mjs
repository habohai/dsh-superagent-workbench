import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  addWorktree,
  callPanel,
  callTool,
  createGitRepo,
  workspaceIndex,
} from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const INIT_TOOL = 'superagent_init'

let host
let ctx
let verifyConfigModule
const handles = []
const PROFILE_VERIFY = {
  timing: 'closeout',
  repos: { profiled: { command: 'pnpm run check', timeoutMs: 123_456 } },
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  verifyConfigModule = await import(
    pathToFileURL(join(host.workspace, 'lib', 'workspace-verify-config.js')).href
  )
  await ctx.plugin(pluginModule, pluginModule.Config({ verify: PROFILE_VERIFY }))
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

function answerInterview(request) {
  return {
    answers: request.questions.map(question => {
      if (question.id === 'workspace-init-range') {
        return { id: question.id, selected: ['2. Basic info + PRD/design draft'] }
      }
      if (question.id === 'workspace-init-requirement-source') {
        return { id: question.id, selected: [], custom: 'manual source' }
      }
      if (question.id.startsWith('workspace-init-verify:')) {
        return { id: question.id, selected: [] }
      }
      if (question.id.startsWith('workspace-init-setup:')) {
        return { id: question.id, selected: [] }
      }
      return { id: question.id, selected: [], custom: `answer-${question.id}` }
    }),
  }
}

async function selectRange(agent, workspace, range, requirementSource) {
  const selected = await callPanel(ctx, agent, {
    action: 'init-select',
    path: workspace,
    range,
    ...(requirementSource === undefined ? {} : { requirementSource }),
  })
  assert.equal(selected.ok, true, selected.text)
  assert.equal(selected.value.range, range)
  await waitIdle(agent)
}

async function withInterview(questions, handler) {
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return await handler(request)
  })
  return off
}

function defaultInterview(overrides = {}) {
  return async (request) => ({
    answers: request.questions.map(question => {
      if (Object.hasOwn(overrides, question.id)) {
        return { id: question.id, ...overrides[question.id] }
      }
      if (question.id.startsWith('workspace-init-verify:')) {
        return { id: question.id, selected: [] }
      }
      if (question.id.startsWith('workspace-init-setup:')) {
        return { id: question.id, selected: [] }
      }
      return { id: question.id, selected: [], custom: `answer-${question.id}` }
    }),
  })
}

test('range 2 runs the same fixed interview, drafts missing PRD/design with TBD markers, and appends one range-2 record', async () => {
  const { workspace, agent, base } = await createWorkspace('range2-draft', 'Range Two Draft')
  const repoMain = join(base, 'repo-main')
  await createGitRepo(repoMain)
  addWorktree(repoMain, join(workspace, 'api'), 'feat-api')
  await writeFile(
    join(workspace, 'WORKSPACE.md'),
    workspaceIndex('Range Two Draft', [{ slot: 'api', repository: 'repo-main', branch: 'feat-api' }]),
    'utf8',
  )
  await writeFile(join(workspace, 'docs', 'README.md'), '# Existing docs\n\nHuman reference notes.\n', 'utf8')

  await selectRange(agent, workspace, 2, 'requirements/source.md')
  assert.ok(
    promptTexts(agent).some(text => (
      text.includes('Selected initialization range: 2')
      && text.includes('Requirement source: requirements/source.md')
      && text.includes('workspace-init')
    )),
    'the panel path sends the fixed range-2 prompt to the bound Domain Lead',
  )

  const questions = []
  const off = await withInterview(questions, defaultInterview())
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.match(executed.text, /range 2/i)
  assert.deepEqual(
    questions.map(question => question.id),
    ['proto.link', 'test.env.front', 'test.env.back', 'test.env.creds', 'repo.start', 'conventions', 'workspace-init-verify:api', 'workspace-init-setup:api'],
    'range 2 reuses the fixed requirements interview, then asks the verification-config confirmation for the listed slot',
  )
  const verifyQuestion = questions.find(question => question.id === 'workspace-init-verify:api')
  assert.match(verifyQuestion.question, /没有探测到/u, 'no verification command is claimed when none was detected')
  assert.equal(verifyQuestion.options, undefined, 'no verification command is invented')
  assert.equal(await pathExists(join(workspace, '.scratch', 'verify-config.json')), false, 'a skipped confirmation writes nothing')

  const agents = await readFile(join(workspace, 'AGENTS.md'), 'utf8')
  for (const key of ['proto.link', 'test.env.front', 'test.env.back', 'test.env.creds', 'repo.start', 'conventions']) {
    assert.match(
      agents,
      new RegExp(`<!-- wb:${key.replace(/\./gu, '\\.')} --> answer-${key.replace(/\./gu, '\\.')}`),
      `range 2 fills the shared AGENTS.md slot ${key}`,
    )
  }

  assert.equal(await pathExists(join(workspace, 'docs', 'prd.md')), true)
  assert.equal(await pathExists(join(workspace, 'docs', 'design.md')), true)
  const prd = await readFile(join(workspace, 'docs', 'prd.md'), 'utf8')
  const design = await readFile(join(workspace, 'docs', 'design.md'), 'utf8')
  for (const [name, draft] of [['prd', prd], ['design', design]]) {
    assert.match(draft, /Range Two Draft/u, `${name} names the Workspace`)
    assert.match(draft, /Requirement source: requirements\/source\.md/u, `${name} carries the form's requirement source`)
    assert.match(draft, /待补/u, `${name} marks unknown items as 待补`)
    assert.match(draft, /\[待补\]/u, `${name} has explicit pending items`)
    assert.match(draft, /api/u, `${name} lists the existing repository`)
    assert.match(draft, /feat-api/u, `${name} lists the repository branch`)
    assert.match(draft, /docs\/README\.md/u, `${name} references existing documentation`)
    assert.match(draft, /answer-proto\.link/u, `${name} uses the recorded requirements interview answer`)
  }

  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  const ids = recordIds(ledger)
  assert.equal(ids.length, 1, 'range 2 appends exactly one initialization record')
  assert.match(ids[0], /^init-range2-/u)
  assert.match(ledger, /- \*\*Author\*\*: workspace-init/u)
  assert.match(ledger, /- \*\*Origin\*\*: human-confirmed/u)
  assert.match(ledger, /- \*\*Status\*\*: confirmed/u)
  assert.match(ledger, /Workspace initialization \(range 2\)\./u)
  assert.match(ledger, /Requirement source: requirements\/source\.md/u)
  assert.equal((ledger.match(/Workspace initialization \(range [13-4]\)\./gu) ?? []).length, 0)
  assert.equal((ledger.match(/Workspace initialization \(range 2\)\./gu) ?? []).length, 1)
  for (const linked of ['docs/prd.md', 'docs/design.md', 'AGENTS.md', 'docs/README.md']) {
    assert.ok(ledger.includes(`  - ${linked}`), `the range-2 record links ${linked}`)
  }
  assert.ok(ledger.includes('  - doc: docs/prd.md'), 'the generated PRD is in the impact scope')
  assert.ok(ledger.includes('  - doc: docs/design.md'), 'the generated design is in the impact scope')
  assert.ok(ledger.includes('  - repo: api'), 'the existing repository is in the impact scope')

  const notes = await readdir(join(workspace, 'docs', 'notes'))
  assert.equal(notes.some(name => name.includes('current-state')), false, 'range 2 never writes range-3 recon notes')

  const status = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
  assert.equal(status.ok, true, status.text)
  assert.equal(status.value.init.range, 2)
  assert.equal(status.value.init.requirementSource, 'requirements/source.md')
  assert.equal(status.value.init.source, 'file')
  assert.equal(status.value.init.pendingRecord, false)
  assert.equal(status.value.init.conflict, undefined)
})

test('range 2 leaves an existing PRD untouched and drafts only the missing design', async () => {
  const { workspace, agent } = await createWorkspace('range2-existing', 'Existing PRD')
  const handWritten = '# Hand PRD\n\n这片正文由人维护，初始化不得改动。\n'
  await writeFile(join(workspace, 'docs', 'prd.md'), handWritten, 'utf8')

  await selectRange(agent, workspace, 2, 'human source')
  const questions = []
  const off = await withInterview(questions, defaultInterview())
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.match(executed.text, /docs\/prd\.md/u)
  assert.match(executed.text, /skip/i)
  assert.equal(await readFile(join(workspace, 'docs', 'prd.md'), 'utf8'), handWritten, 'existing PRD is byte-for-byte untouched')
  assert.equal(await pathExists(join(workspace, 'docs', 'design.md')), true, 'the missing design is drafted')
  const design = await readFile(join(workspace, 'docs', 'design.md'), 'utf8')
  assert.match(design, /Requirement source: human source/u)
  assert.match(design, /Existing PRD/u, 'the design draft references the existing PRD input')
  assert.match(design, /待补/u)

  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  const ids = recordIds(ledger)
  assert.equal(ids.length, 1)
  assert.match(ids[0], /^init-range2-/u)
  assert.match(ledger, /Requirement source: human source/u)
  for (const linked of ['docs/prd.md', 'docs/design.md']) {
    assert.ok(ledger.includes(`  - ${linked}`), `the record links both the existing and generated draft ${linked}`)
  }
})

test('range 2 leaves an existing design untouched and drafts only the missing PRD', async () => {
  const { workspace, agent } = await createWorkspace('range2-existing-design', 'Existing Design')
  const handWritten = '# Hand Design\n\n这片设计正文由人维护，初始化不得改动。\n'
  await writeFile(join(workspace, 'docs', 'design.md'), handWritten, 'utf8')

  await selectRange(agent, workspace, 2, 'design source')
  const questions = []
  const off = await withInterview(questions, defaultInterview())
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.match(executed.text, /docs\/design\.md/u)
  assert.match(executed.text, /skip/i)
  assert.equal(await readFile(join(workspace, 'docs', 'design.md'), 'utf8'), handWritten, 'existing design is byte-for-byte untouched')
  assert.equal(await pathExists(join(workspace, 'docs', 'prd.md')), true, 'the missing PRD is drafted')
  const prd = await readFile(join(workspace, 'docs', 'prd.md'), 'utf8')
  assert.match(prd, /Requirement source: design source/u)
  assert.match(prd, /Existing design/u, 'the PRD draft references the existing design input')
  assert.match(prd, /待补/u)

  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  const ids = recordIds(ledger)
  assert.equal(ids.length, 1)
  assert.match(ids[0], /^init-range2-/u)
  assert.match(ledger, /Requirement source: design source/u)
  for (const linked of ['docs/prd.md', 'docs/design.md']) {
    assert.ok(ledger.includes(`  - ${linked}`), `the record links both the generated and existing draft ${linked}`)
  }
})

test('range 2 keeps a human-created PRD during the interview wait and reports it skipped', async () => {
  const { workspace, agent } = await createWorkspace('range2-human-during-wait', 'Human During Wait')
  const prdPath = join(workspace, 'docs', 'prd.md')
  const human = '# Human PRD during wait\n\nCreated while the fixed interview was on screen.\n'
  await selectRange(agent, workspace, 2, 'wait source')
  const questions = []
  const off = await withInterview(questions, async (request) => {
    await writeFile(prdPath, human, 'utf8')
    return await defaultInterview()(request)
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.equal(await readFile(prdPath, 'utf8'), human, 'the file created during the wait is never overwritten')
  assert.equal(await pathExists(join(workspace, 'docs', 'design.md')), true)
  const design = await readFile(join(workspace, 'docs', 'design.md'), 'utf8')
  assert.match(design, /Requirement source: wait source/u)
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.equal(recordIds(ledger).length, 1)
  assert.ok(ledger.includes('  - docs/prd.md'))
})

test('range 2 marks an empty requirement source as 待补 in both drafts and the record', async () => {
  const { workspace, agent } = await createWorkspace('range2-source-pending', 'Pending Source')
  await selectRange(agent, workspace, 2)
  const questions = []
  const off = await withInterview(questions, defaultInterview())
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, {
      action: 'execute',
      requirementSource: 'model-invented source',
    })
    if (executed.isError) {
      executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
    }
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  const prd = await readFile(join(workspace, 'docs', 'prd.md'), 'utf8')
  const design = await readFile(join(workspace, 'docs', 'design.md'), 'utf8')
  assert.match(prd, /Requirement source: 待补/u)
  assert.match(design, /Requirement source: 待补/u)
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.match(ledger, /Requirement source: 待补/u)
  assert.equal(recordIds(ledger).length, 1)
  assert.equal(ledger.includes('model-invented source'), false, 'an empty source stays 待补 and is never model-generated')
  assert.equal(prd.includes('model-invented source'), false)
  assert.equal(design.includes('model-invented source'), false)
})

test('range 2 never lets a model-supplied requirement source overwrite the recorded human source', async () => {
  const { workspace, agent } = await createWorkspace('range2-source-authority', 'Source Authority')
  await selectRange(agent, workspace, 2, 'human-confirmed source')
  const questions = []
  const off = await withInterview(questions, defaultInterview())
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, {
      action: 'execute',
      requirementSource: 'model-invented source',
    })
    if (executed.isError) {
      executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
    }
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  const prd = await readFile(join(workspace, 'docs', 'prd.md'), 'utf8')
  const design = await readFile(join(workspace, 'docs', 'design.md'), 'utf8')
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  for (const [name, content] of [['prd', prd], ['design', design], ['ledger', ledger]]) {
    assert.match(content, /Requirement source: human-confirmed source/u, `${name} carries the form source`)
    assert.equal(content.includes('model-invented source'), false, `${name} never contains a model-invented source`)
  }
  const status = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
  assert.equal(status.ok, true, status.text)
  assert.equal(status.value.init.requirementSource, 'human-confirmed source')
})

test('range 2 drafts nothing when the fixed interview times out, then completes on a later run', async () => {
  const { workspace, agent } = await createWorkspace('range2-timeout', 'Timeout Range Two')
  await selectRange(agent, workspace, 2, 'timeout source')
  const before = await readFile(join(workspace, 'AGENTS.md'), 'utf8')
  const { UserQuestionError } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-user-questions', 'lib', 'index.js')).href
  )
  const off = ctx.on('user-questions/request', async () => {
    throw new UserQuestionError('ask_user_question timed out before the user answered', 'ASK_TIMED_OUT')
  })
  let timedOut
  try {
    timedOut = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(timedOut.isError, false, timedOut.text)
  assert.match(timedOut.text, /timed out|skipped/i)
  assert.equal(await readFile(join(workspace, 'AGENTS.md'), 'utf8'), before)
  assert.equal(await pathExists(join(workspace, 'docs', 'prd.md')), false, 'a timed-out range 2 drafts no PRD')
  assert.equal(await pathExists(join(workspace, 'docs', 'design.md')), false, 'a timed-out range 2 drafts no design')
  assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), false, 'a timed-out range 2 writes no record')

  const questions = []
  const retryOff = await withInterview(questions, defaultInterview())
  let retried
  try {
    retried = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    retryOff()
  }
  assert.equal(retried.isError, false, retried.text)
  assert.equal(questions.length, 6)
  assert.equal(await pathExists(join(workspace, 'docs', 'prd.md')), true)
  assert.equal(await pathExists(join(workspace, 'docs', 'design.md')), true)
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.equal(recordIds(ledger).length, 1)
  assert.match(ledger, /Requirement source: timeout source/u)
})

test('the Agent workspace-create path reaches the same range-2 flow', async () => {
  const base = await freshDir('range2-agent-path')
  const workspacePath = join(base, 'created-in-tool')
  const agent = await newAgent('range2-agent-path-main', base)
  const questions = []
  const off = await withInterview(questions, answerInterview)
  let created
  let executed
  try {
    created = await callTool(ctx, agent, WORKSPACE_TOOL, {
      action: 'create',
      path: workspacePath,
      title: 'Agent Range Two',
    })
    assert.equal(created.isError, false, created.text)
    const leadId = created.result.value.workspace.planningSessionId
    assert.ok(leadId)
    assert.notEqual(leadId, 'range2-agent-path-main')
    const lead = ctx.agents.get(leadId)
    assert.ok(lead, 'the created Domain Lead is live')
    await waitIdle(lead)
    const prepared = await callTool(ctx, lead, INIT_TOOL, { action: 'prepare' })
    assert.equal(prepared.isError, false, prepared.text)
    assert.match(prepared.text, /Selected initialization range: 2/u)
    assert.match(prepared.text, /manual source/u)
    assert.match(prepared.text, /workspace-init/u)
    executed = await callTool(ctx, lead, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.deepEqual(
    questions.map(question => question.id),
    [
      'workspace-init-range',
      'workspace-init-requirement-source',
      'proto.link',
      'test.env.front',
      'test.env.back',
      'test.env.creds',
      'repo.start',
      'conventions',
    ],
    'the Agent path asks the fixed range, source, and shared interview questions only',
  )
  const root = await realpath(workspacePath)
  assert.match(await readFile(join(root, 'docs', 'prd.md'), 'utf8'), /Requirement source: manual source/u)
  assert.match(await readFile(join(root, 'docs', 'design.md'), 'utf8'), /Requirement source: manual source/u)
  const ledger = await readFile(join(root, 'docs', 'notes', 'context.md'), 'utf8')
  assert.equal(recordIds(ledger).length, 1)
  assert.match(recordIds(ledger)[0], /^init-range2-/u)
  assert.match(ledger, /Requirement source: manual source/u)
})

test('the user-invocable workspace-init skill reaches the same range-2 flow', async () => {
  const { workspace, agent } = await createWorkspace('range2-manual-path', 'Manual Range Two')
  const skill = await ctx.skills.get('workspace-init', { scope: agent })
  assert.ok(skill)
  assert.equal(skill.invocation.userInvocable, true)
  assert.equal(skill.invocation.modelInvocable, true)
  assert.match(skill.content, /"action": "execute"/u)
  assert.match(skill.content, /Range 2/u)
  const loaded = await callTool(ctx, agent, 'skill', { name: 'workspace-init' })
  assert.equal(loaded.isError, false, loaded.text)

  const questions = []
  const off = await withInterview(questions, answerInterview)
  let prepared
  let executed
  try {
    prepared = await callTool(ctx, agent, INIT_TOOL, { action: 'prepare' })
    assert.equal(prepared.isError, false, prepared.text)
    assert.match(prepared.text, /Selected initialization range: 2/u)
    assert.match(prepared.text, /Requirement source: manual source/u)
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.deepEqual(
    questions.map(question => question.id),
    [
      'workspace-init-range',
      'workspace-init-requirement-source',
      'proto.link',
      'test.env.front',
      'test.env.back',
      'test.env.creds',
      'repo.start',
      'conventions',
    ],
  )
  assert.match(await readFile(join(workspace, 'docs', 'prd.md'), 'utf8'), /Requirement source: manual source/u)
  assert.match(await readFile(join(workspace, 'docs', 'design.md'), 'utf8'), /Requirement source: manual source/u)
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.equal(recordIds(ledger).length, 1)
  assert.match(ledger, /Workspace initialization \(range 2\)\./u)
})

async function installRepoSlots(workspace, title, slots) {
  for (const { slot, files = {} } of slots) {
    await mkdir(join(workspace, slot), { recursive: true })
    for (const [relative, content] of Object.entries(files)) {
      const path = join(workspace, slot, relative)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content, 'utf8')
    }
  }
  await writeFile(join(workspace, 'WORKSPACE.md'), workspaceIndex(title, slots.map(({ slot }) => ({
    slot,
    repository: `${slot}-repo`,
    branch: `feat-${slot}`,
  }))), 'utf8')
}

test('range 2 also probes and confirms environment setup conventions after the verification commands', async () => {
  const title = 'Range Two Setup'
  const { workspace, agent } = await createWorkspace('range2-setup', title)
  await installRepoSlots(workspace, title, [
    {
      slot: 'api',
      files: {
        'package.json': JSON.stringify({ scripts: { check: 'node --test' }, packageManager: 'pnpm@11.5.1' }),
        '.mise.toml': '[tools]\npython = "3.12.0"\n',
      },
    },
  ])

  await selectRange(agent, workspace, 2, 'requirements/setup.md')
  const questions = []
  const off = await withInterview(questions, defaultInterview({
    'workspace-init-verify:api': { selected: ['pnpm run check'] },
    'workspace-init-setup:api': { selected: ['mise install'] },
  }))
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)

  const ids = questions.map(question => question.id)
  assert.ok(ids.includes('workspace-init-setup:api'), 'range 2 probes the setup convention as well')
  assert.ok(
    ids.indexOf('workspace-init-setup:api') > ids.indexOf('workspace-init-verify:api'),
    'the setup question comes after the verification-command question',
  )
  const setupQuestion = questions.find(question => question.id === 'workspace-init-setup:api')
  assert.deepEqual(setupQuestion.options.map(option => option.label), ['mise install', 'pnpm install'])
  assert.match(setupQuestion.detail, /\.mise\.toml/u)

  const config = JSON.parse(await readFile(join(workspace, '.scratch', 'verify-config.json'), 'utf8'))
  assert.equal(config.repos.api.command, 'pnpm run check')
  assert.equal(config.repos.api.setup, 'mise install')
  const audit = (await readFile(join(workspace, '.scratch', 'verify-config-audit.jsonl'), 'utf8'))
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(audit.length, 2)
  assert.equal(audit[1].after.repos.api.setup, 'mise install')
  assert.match(audit[1].reason, /environment setup/u)

  assert.equal(executed.result.value.setupDiscovery.status, 'written')
  assert.deepEqual(executed.result.value.setupDiscovery.written, ['api'])
  assert.match(executed.text, /Environment setup discovery/u)
  assert.equal(await pathExists(join(workspace, 'docs', 'prd.md')), true,
    'range 2 still drafts the missing PRD/design after the setup confirmation')
})

test('range 2 skips verification cards covered by the profile and a setup-only write keeps the profile commands and timing', async () => {
  const title = 'Range Two Setup Profile Fallback'
  const { workspace, agent } = await createWorkspace('range2-setup-profile-fallback', title)
  await installRepoSlots(workspace, title, [
    {
      slot: 'profiled',
      files: {
        'package.json': JSON.stringify({ scripts: { check: 'node --test' }, packageManager: 'pnpm@11.5.1' }),
        '.mise.toml': '[tools]\nnode = "24.15.0"\n',
      },
    },
  ])

  await selectRange(agent, workspace, 2, 'requirements/setup.md')
  const questions = []
  const off = await withInterview(questions, defaultInterview({
    'workspace-init-setup:profiled': { selected: ['mise install'] },
  }))
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)

  const ids = questions.map(question => question.id)
  assert.deepEqual(
    ids.filter(id => id.startsWith('workspace-init-verify:')),
    [],
    'the profile verify command covers the slot, so range 2 asks no verification-command card',
  )
  assert.deepEqual(
    ids.filter(id => id.startsWith('workspace-init-setup:')),
    ['workspace-init-setup:profiled'],
    'range 2 still asks the setup card after the verification step is skipped',
  )
  assert.equal(executed.result.value.verifyDiscovery.status, 'existing')
  assert.deepEqual(executed.result.value.verifyDiscovery.written, [])

  const config = JSON.parse(await readFile(join(workspace, '.scratch', 'verify-config.json'), 'utf8'))
  assert.equal(config.repos.profiled.setup, 'mise install')
  assert.equal(config.repos.profiled.command, undefined)

  const resolved = await verifyConfigModule.resolveWorkspaceVerifyConfig({
    workspace,
    profile: PROFILE_VERIFY,
  })
  assert.equal(resolved.source, 'profile')
  assert.deepEqual(resolved.config, PROFILE_VERIFY,
    'the profile command and its closeout timing remain effective after the setup-only write')

  const visibleWithoutProfile = await verifyConfigModule.readWorkspaceVerifyVisibility({ workspace })
  assert.equal(visibleWithoutProfile.status, 'unconfigured')
  assert.equal(visibleWithoutProfile.unconfigured, true)
})


test('range 2 materializes a partially covering profile over a setup-only file without losing its setup entries', async () => {
  const title = 'Range Two Partial Profile Setup Only'
  const { workspace, agent } = await createWorkspace('range2-partial-profile-setup-only', title)
  await installRepoSlots(workspace, title, [
    {
      slot: 'profiled',
      files: {
        'package.json': JSON.stringify({ scripts: { check: 'node --test' }, packageManager: 'pnpm@11.5.1' }),
      },
    },
    {
      slot: 'web',
      files: {
        'package.json': JSON.stringify({ scripts: { check: 'vite build && node --test' }, packageManager: 'pnpm@11.5.1' }),
      },
    },
  ])
  await mkdir(join(workspace, '.scratch'), { recursive: true })
  const existing = {
    timing: 'each',
    repos: {
      profiled: { setup: 'mise install' },
      web: { setup: 'pnpm install' },
    },
  }
  await writeFile(
    join(workspace, '.scratch', 'verify-config.json'),
    `${JSON.stringify(existing, null, 2)}\n`,
    'utf8',
  )

  await selectRange(agent, workspace, 2, 'requirements/partial-profile.md')
  const questions = []
  const off = await withInterview(questions, defaultInterview({
    'workspace-init-verify:web': { selected: ['pnpm run check'] },
  }))
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)

  const ids = questions.map(question => question.id)
  assert.deepEqual(
    ids.filter(id => id.startsWith('workspace-init-verify:')),
    ['workspace-init-verify:web'],
    'only the slot not covered by the profile gets a verification card',
  )
  assert.deepEqual(
    ids.filter(id => id.startsWith('workspace-init-setup:')),
    [],
    'both setup conventions were already recorded in the setup-only file',
  )
  const discovery = executed.result.value.verifyDiscovery
  assert.equal(discovery.status, 'written')
  assert.deepEqual(discovery.written, ['web'])

  const config = JSON.parse(await readFile(join(workspace, '.scratch', 'verify-config.json'), 'utf8'))
  assert.equal(config.timing, 'closeout', 'the profile timing replaces the ineffective setup-only timing')
  assert.deepEqual(config.repos.profiled, {
    command: PROFILE_VERIFY.repos.profiled.command,
    timeoutMs: PROFILE_VERIFY.repos.profiled.timeoutMs,
    setup: 'mise install',
  }, 'the profile command and timeoutMs are materialized and the setup convention survives')
  assert.equal(config.repos.web.command, 'pnpm run check')
  assert.equal(config.repos.web.setup, 'pnpm install')

  const resolved = await verifyConfigModule.resolveWorkspaceVerifyConfig({ workspace, profile: PROFILE_VERIFY })
  assert.equal(resolved.source, 'workspace')
  if (resolved.source !== 'workspace') throw new Error('expected the written Workspace file to win')
  assert.equal(resolved.config.timing, 'closeout')
  assert.equal(resolved.config.repos.profiled.command, PROFILE_VERIFY.repos.profiled.command)
  assert.equal(resolved.config.repos.profiled.timeoutMs, PROFILE_VERIFY.repos.profiled.timeoutMs)
  assert.equal(resolved.config.repos.profiled.setup, 'mise install')
  assert.equal(resolved.config.repos.web.command, 'pnpm run check')
  assert.equal(resolved.config.repos.web.setup, 'pnpm install')
})
