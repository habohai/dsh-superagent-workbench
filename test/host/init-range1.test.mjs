import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  addWorktree,
  callPanel,
  callTool,
  createGitRepo,
  snapshotDirectory,
  workspaceIndex,
} from './helpers/workspace-fixture.mjs'

const INIT_TOOL = 'superagent_init'

let host
let ctx
let pluginModule
let verifyConfigModule
const handles = []
const PROFILE_VERIFY = {
  timing: 'closeout',
  repos: { profiled: { command: 'pnpm run check', timeoutMs: 123_456 } },
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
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

async function selectRange(agent, workspace, range) {
  const selected = await callPanel(ctx, agent, { action: 'init-select', path: workspace, range })
  assert.equal(selected.ok, true, selected.text)
  assert.equal(selected.value.range, range)
  await waitIdle(agent)
}

function promptTexts(agent) {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message')
    .map(event => event.data.content.map(block => block.text ?? '').join(''))
}

async function answerInterview(request, overrides = {}) {
  return {
    answers: request.questions.map((question) => {
      if (Object.hasOwn(overrides, question.id)) return { id: question.id, ...overrides[question.id] }
      if (question.id === 'workspace-init-range') {
        return { id: question.id, selected: ['1. AGENTS basic info only'] }
      }
      if (question.id === 'repo.start') return { id: question.id, selected: [], custom: '' }
      return { id: question.id, selected: [], custom: `answer-${question.id}` }
    }),
  }
}

test('range 1 asks the five human slots plus a probed start-command confirmation and fills AGENTS.md', async () => {
  const { workspace, agent, base } = await createWorkspace('range1-five-slots', 'Range One Five')
  const repoMain = join(base, 'repo-main')
  await createGitRepo(repoMain)
  const repoDir = join(workspace, 'api')
  addWorktree(repoMain, repoDir, 'feat-api')
  await writeFile(
    join(repoDir, 'package.json'),
    JSON.stringify({ scripts: { dev: 'vite', start: 'node .', build: 'tsc' } }),
    'utf8',
  )
  await writeFile(
    join(repoDir, 'Makefile'),
    'build:\n\tgo build ./...\n\nrun:\n\tgo run ./cmd/api\n\ndev:\n\tgo run ./cmd/api -dev\n',
    'utf8',
  )

  await selectRange(agent, workspace, 1)
  const before = await snapshotDirectory(workspace)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => (
        question.id === 'repo.start'
          ? { id: question.id, selected: ['cd api && pnpm run dev'] }
          : { id: question.id, selected: [], custom: `answer-${question.id}` }
      )),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.match(executed.text, /range 1/i)

  assert.deepEqual(
    questions.map(question => question.id),
    ['proto.link', 'test.env.front', 'test.env.back', 'test.env.creds', 'repo.start', 'conventions'],
  )
  const startQuestion = questions.find(question => question.id === 'repo.start')
  assert.deepEqual(
    startQuestion.options.map(option => option.label),
    [
      'cd api && pnpm run dev',
      'cd api && pnpm run start',
      'cd api && make run',
      'cd api && make dev',
    ],
  )
  for (const question of questions) {
    if (question.id === 'repo.start') continue
    assert.equal(question.options, undefined, `${question.id} stays a free-text question`)
  }

  const agents = await readFile(join(workspace, 'AGENTS.md'), 'utf8')
  for (const key of ['proto.link', 'test.env.front', 'test.env.back', 'test.env.creds', 'conventions']) {
    assert.match(agents, new RegExp(`<!-- wb:${key.replace(/\./gu, '\\.')} --> answer-${key.replace(/\./gu, '\\.')}`))
  }
  assert.match(agents, /<!-- wb:repo\.start --> cd api && pnpm run dev/u)
  assert.doesNotMatch(agents, /<!-- TODO -->/u)

  assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), true)
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.match(ledger, /- \*\*Author\*\*: workspace-init/u)
  assert.match(ledger, /- \*\*Origin\*\*: human-confirmed/u)
  assert.match(ledger, /- \*\*Status\*\*: confirmed/u)
  assert.match(ledger, /Workspace initialization \(range 1\)\./u)
  assert.match(ledger, /Requirement source: 待补/u)
  assert.match(ledger, /AGENTS\.md/u)

  assert.equal(await pathExists(join(workspace, 'docs', 'prd.md')), false, 'range 1 never creates PRD')
  assert.equal(await pathExists(join(workspace, 'docs', 'design.md')), false, 'range 1 never creates design')
  const after = await snapshotDirectory(workspace)
  const changed = Object.keys(after).filter(key => after[key] !== before[key])
  for (const key of changed) {
    assert.ok(
      key === 'AGENTS.md' || key === 'docs/' || key.startsWith('docs/notes/'),
      `range 1 changed only AGENTS.md and the context record, not ${key}`,
    )
  }

  const status = await callPanel(ctx, agent, { action: 'init-status', path: workspace })
  assert.equal(status.ok, true, status.text)
  assert.equal(status.value.init.range, 1)
  assert.equal(status.value.init.source, 'file')
  assert.equal(status.value.init.conflict, undefined)
})

test('range 1 creates a missing AGENTS.md template and leaves skipped slots empty', async () => {
  const { workspace, agent } = await createWorkspace('range1-missing-agents', 'Missing Agents')
  await rm(join(workspace, 'AGENTS.md'))
  await selectRange(agent, workspace, 1)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => (
        question.id === 'proto.link'
          ? { id: question.id, selected: [], custom: 'https://proto.example.invalid/1' }
          : { id: question.id, selected: [], custom: '' }
      )),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.deepEqual(
    questions.map(question => question.id),
    ['proto.link', 'test.env.front', 'test.env.back', 'test.env.creds', 'repo.start', 'conventions'],
  )
  const agents = await readFile(join(workspace, 'AGENTS.md'), 'utf8')
  assert.match(agents, /^# Missing Agents$/mu)
  assert.match(agents, /## 它是什么/u)
  assert.match(agents, /<!-- wb:proto\.link --> https:\/\/proto\.example\.invalid\/1/u)
  assert.match(agents, /<!-- wb:test\.env\.front --> <!-- TODO -->/u)
  assert.match(agents, /<!-- wb:test\.env\.back --> <!-- TODO -->/u)
  assert.match(agents, /<!-- wb:test\.env\.creds --> <!-- TODO -->/u)
  assert.match(agents, /<!-- wb:repo\.start --> <!-- TODO -->/u)
  assert.match(agents, /<!-- wb:conventions --> <!-- TODO -->/u)
  assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), true)
})

test('range 1 asks only fillable slots, keeps existing values, and never writes a deleted marker', async () => {
  const { workspace, agent } = await createWorkspace('range1-slot-rules', 'Slot Rules')
  const custom = `# Hand Title

Custom preamble stays.

- 原型：<!-- wb:proto.link --> 待确认 <!-- TODO -->
- 前端：<!-- wb:test.env.front --> http://hand.example.invalid
- 后端：<!-- wb:test.env.back -->
- 账号：<!-- wb:test.env.creds --> <!-- TODO -->

<!-- wb:repo.start --> <!-- TODO -->

Custom conventions are mine.
`
  await writeFile(join(workspace, 'AGENTS.md'), custom, 'utf8')
  await selectRange(agent, workspace, 1)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map((question) => {
        if (question.id === 'proto.link') return { id: question.id, selected: [], custom: 'proto-answer' }
        if (question.id === 'test.env.back') return { id: question.id, selected: [], custom: 'back-answer' }
        if (question.id === 'repo.start') return { id: question.id, selected: [], custom: 'make dev' }
        return { id: question.id, selected: [], custom: '' }
      }),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.deepEqual(
    questions.map(question => question.id),
    ['proto.link', 'test.env.back', 'test.env.creds', 'repo.start'],
    'filled values and a deleted marker are not asked',
  )
  const agents = await readFile(join(workspace, 'AGENTS.md'), 'utf8')
  assert.match(agents, /^# Hand Title$/mu, 'existing content is never rebuilt')
  assert.match(agents, /Custom preamble stays\./u)
  assert.match(agents, /Custom conventions are mine\./u)
  assert.match(agents, /<!-- wb:proto\.link --> proto-answer/u)
  assert.match(agents, /<!-- wb:test\.env\.front --> http:\/\/hand\.example\.invalid/u)
  assert.match(agents, /<!-- wb:test\.env\.back --> back-answer/u)
  assert.match(agents, /<!-- wb:test\.env\.creds --> <!-- TODO -->/u, 'a skipped slot stays empty')
  assert.match(agents, /<!-- wb:repo\.start --> make dev/u)
  assert.doesNotMatch(agents, /<!-- wb:conventions -->/u, 'a deleted marker is human takeover')
  assert.doesNotMatch(agents, /待确认/u)
})

test('range 1 keeps human edits made while the interview is on screen', async () => {
  const { workspace, agent } = await createWorkspace('range1-during-wait', 'During Wait')
  const agentsPath = join(workspace, 'AGENTS.md')
  const template = await readFile(agentsPath, 'utf8')
  const handEdited = template
    .replace(
      '<!-- wb:test.env.front --> <!-- TODO -->',
      '<!-- wb:test.env.front --> http://hand.example.invalid',
    )
    .replace(
      '## 约定与禁忌\n\n<!-- wb:conventions --> <!-- TODO -->\n',
      '## 约定与禁忌\n\n人工接管。\n',
    )
  await selectRange(agent, workspace, 1)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    await writeFile(agentsPath, handEdited, 'utf8')
    return {
      answers: request.questions.map(question => ({
        id: question.id,
        selected: [],
        custom: `answer-${question.id}`,
      })),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.equal(questions.length, 6, 'the snapshot before the wait decided what to ask')
  const agents = await readFile(agentsPath, 'utf8')
  assert.match(agents, /<!-- wb:test\.env\.front --> http:\/\/hand\.example\.invalid/u)
  assert.doesNotMatch(agents, /answer-test\.env\.front/u, 'a hand-written value is never overwritten')
  assert.match(agents, /人工接管。/u)
  assert.doesNotMatch(agents, /<!-- wb:conventions -->/u, 'a marker deleted during the wait stays deleted')
  assert.doesNotMatch(agents, /answer-conventions/u)
  assert.match(agents, /<!-- wb:proto\.link --> answer-proto\.link/u, 'untouched slots still take their answers')
})

test('range 1 still asks for the start command without candidates and a skip keeps the slot open', async () => {
  const { workspace, agent } = await createWorkspace('range1-no-candidates', 'No Candidates')
  await selectRange(agent, workspace, 1)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => ({ id: question.id, selected: [], custom: '' })),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  const startQuestion = questions.find(question => question.id === 'repo.start')
  assert.ok(startQuestion, 'the start command is still asked with no candidates')
  assert.equal(startQuestion.options, undefined)
  const agents = await readFile(join(workspace, 'AGENTS.md'), 'utf8')
  for (const key of ['proto.link', 'test.env.front', 'test.env.back', 'test.env.creds', 'repo.start', 'conventions']) {
    assert.match(agents, new RegExp(`<!-- wb:${key.replace(/\./gu, '\\.')} --> <!-- TODO -->`))
  }
  assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), true)
})

test('range 1 timeout writes nothing and late answers are not backfilled', async () => {
  const { workspace, agent } = await createWorkspace('range1-timeout', 'Timeout Range')
  const before = await readFile(join(workspace, 'AGENTS.md'), 'utf8')
  await selectRange(agent, workspace, 1)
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
  assert.equal(
    await pathExists(join(workspace, 'docs', 'notes', 'context.md')),
    false,
    'a timed-out interview is not reported as a completed initialization',
  )

  // A later run writes only answers it actually receives; missing answers stay open.
  const answered = []
  const retryOff = ctx.on('user-questions/request', async (request) => {
    answered.push(...request.questions)
    return {
      answers: request.questions
        .filter(question => question.id === 'proto.link')
        .map(question => ({ id: question.id, selected: [], custom: 'late-but-now' })),
    }
  })
  let retried
  try {
    retried = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    retryOff()
  }
  assert.equal(retried.isError, false, retried.text)
  assert.deepEqual(
    answered.map(question => question.id),
    ['proto.link', 'test.env.front', 'test.env.back', 'test.env.creds', 'repo.start', 'conventions'],
  )
  const after = await readFile(join(workspace, 'AGENTS.md'), 'utf8')
  assert.match(after, /<!-- wb:proto\.link --> late-but-now/u)
  assert.match(after, /<!-- wb:test\.env\.front --> <!-- TODO -->/u)
  assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), true)
})

test('re-initialization fills only still-open slots and appends another range-1 record', async () => {
  const { workspace, agent } = await createWorkspace('range1-reinit', 'Reinit')
  await selectRange(agent, workspace, 1)
  let off = ctx.on('user-questions/request', async (request) => ({
    answers: request.questions.map(question => (
      question.id === 'proto.link'
        ? { id: question.id, selected: [], custom: 'first-proto' }
        : { id: question.id, selected: [], custom: '' }
    )),
  }))
  try {
    const first = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
    assert.equal(first.isError, false, first.text)
  } finally {
    off()
  }
  assert.match(await readFile(join(workspace, 'AGENTS.md'), 'utf8'), /<!-- wb:proto\.link --> first-proto/u)

  const questions = []
  off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => (
        question.id === 'test.env.front'
          ? { id: question.id, selected: [], custom: 'second-front' }
          : { id: question.id, selected: [], custom: '' }
      )),
    }
  })
  try {
    const second = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
    assert.equal(second.isError, false, second.text)
  } finally {
    off()
  }
  assert.deepEqual(
    questions.map(question => question.id),
    ['test.env.front', 'test.env.back', 'test.env.creds', 'repo.start', 'conventions'],
    'already written slots are not asked again',
  )
  const agents = await readFile(join(workspace, 'AGENTS.md'), 'utf8')
  assert.match(agents, /<!-- wb:proto\.link --> first-proto/u, 'previous answers are never overwritten')
  assert.match(agents, /<!-- wb:test\.env\.front --> second-front/u)
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  const records = [...ledger.matchAll(/<!-- superagent:context-record (init-range1-[a-z0-9-]+) -->/gu)]
  assert.equal(records.length, 2, 'each completed initialization appends a record')
  assert.notEqual(records[0][1], records[1][1], 'record ids stay unique')
  assert.equal((ledger.match(/Workspace initialization \(range 1\)\./gu) ?? []).length, 2)
})

test('the panel-selected range 1 path reaches the same fixed interview flow', async () => {
  const { workspace, agent } = await createWorkspace('range1-panel-path', 'Panel Path')
  const selected = await callPanel(ctx, agent, { action: 'init-select', path: workspace, range: 1 })
  assert.equal(selected.ok, true, selected.text)
  assert.equal(selected.value.prompted, true)
  await waitIdle(agent)
  assert.ok(
    promptTexts(agent).some(text => (
      text.includes('Selected initialization range: 1') && text.includes('workspace-init')
    )),
    'the panel path sends the fixed initialization prompt to the Domain Lead',
  )

  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return await answerInterview(request)
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.deepEqual(
    questions.map(question => question.id),
    ['proto.link', 'test.env.front', 'test.env.back', 'test.env.creds', 'repo.start', 'conventions'],
  )
  assert.match(await readFile(join(workspace, 'AGENTS.md'), 'utf8'), /<!-- wb:proto\.link --> answer-proto\.link/u)
  assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), true)
})

test('the Agent workspace-create path reaches the same fixed interview flow', async () => {
  const base = await freshDir('range1-agent-path')
  const workspacePath = join(base, 'created-in-tool')
  const agent = await newAgent('range1-agent-path-main', base)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return await answerInterview(request)
  })
  let created
  let executed
  try {
    created = await callTool(ctx, agent, 'superagent_workspace', {
      action: 'create',
      path: workspacePath,
      title: 'Agent Path',
    })
    assert.equal(created.isError, false, created.text)
    const leadId = created.result.value.workspace.planningSessionId
    assert.ok(leadId)
    assert.notEqual(leadId, 'range1-agent-path-main')
    const lead = ctx.agents.get(leadId)
    assert.ok(lead, 'the created Domain Lead is live')
    await waitIdle(lead)
    const prepared = await callTool(ctx, lead, INIT_TOOL, { action: 'prepare' })
    assert.equal(prepared.isError, false, prepared.text)
    assert.match(prepared.text, /Selected initialization range: 1/u)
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
      'proto.link',
      'test.env.front',
      'test.env.back',
      'test.env.creds',
      'repo.start',
      'conventions',
    ],
    'the same fixed range and interview questions are asked without model-authored prompts',
  )
  const root = await realpath(workspacePath)
  assert.match(await readFile(join(root, 'AGENTS.md'), 'utf8'), /<!-- wb:proto\.link --> answer-proto\.link/u)
  assert.equal(await pathExists(join(root, 'docs', 'notes', 'context.md')), true)
})

test('the user-invocable workspace-init skill reaches the same fixed interview flow', async () => {
  const { workspace, agent } = await createWorkspace('range1-manual-path', 'Manual Path')
  const skill = await ctx.skills.get('workspace-init', { scope: agent })
  assert.ok(skill)
  assert.equal(skill.invocation.userInvocable, true)
  assert.equal(skill.invocation.modelInvocable, true)
  assert.match(skill.content, /"action": "execute"/u)
  const loaded = await callTool(ctx, agent, 'skill', { name: 'workspace-init' })
  assert.equal(loaded.isError, false, loaded.text)

  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return await answerInterview(request)
  })
  let prepared
  let executed
  try {
    prepared = await callTool(ctx, agent, INIT_TOOL, { action: 'prepare' })
    assert.equal(prepared.isError, false, prepared.text)
    assert.match(prepared.text, /Selected initialization range: 1/u)
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.deepEqual(
    questions.map(question => question.id),
    [
      'workspace-init-range',
      'proto.link',
      'test.env.front',
      'test.env.back',
      'test.env.creds',
      'repo.start',
      'conventions',
    ],
  )
  assert.match(await readFile(join(workspace, 'AGENTS.md'), 'utf8'), /<!-- wb:proto\.link --> answer-proto\.link/u)
  assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), true)
})

test('executing range 4 changes no Workspace files and writes no context record', async () => {
  const { workspace, agent } = await createWorkspace('range4-execute', 'Range Four')
  await selectRange(agent, workspace, 4)
  const before = await snapshotDirectory(workspace)
  const executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  assert.equal(executed.isError, false, executed.text)
  assert.match(executed.text, /range 4/i)
  assert.match(executed.text, /no Workspace files or context record/i)
  assert.deepEqual(await snapshotDirectory(workspace), before)
  assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), false)
})


async function readVerifyConfig(workspace) {
  return JSON.parse(await readFile(join(workspace, '.scratch', 'verify-config.json'), 'utf8'))
}

async function readVerifyAudit(workspace) {
  const text = await readFile(join(workspace, '.scratch', 'verify-config-audit.jsonl'), 'utf8')
  return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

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

test('range 1 probes every repository slot for verification candidates, confirms them, and writes through the verify-config entry', async () => {
  const title = 'Verify Discovery'
  const { workspace, agent } = await createWorkspace('range1-verify-discovery', title)
  await installRepoSlots(workspace, title, [
    {
      slot: 'api',
      files: {
        'package.json': JSON.stringify({ scripts: { check: 'tsc -p . && node --test', test: 'node --test' } }),
        'pnpm-lock.yaml': 'lockfileVersion: 9\n',
        'Makefile': 'check:\n\techo check\n',
      },
    },
    {
      slot: 'web',
      files: {
        'Makefile': 'verify:\n\techo verify\ntest:\n\techo test\n',
        'README.md': '# Web\n\nRun `make verify` before opening a PR.\n',
      },
    },
  ])

  await selectRange(agent, workspace, 1)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => {
        if (question.id === 'workspace-init-verify:api') return { id: question.id, selected: ['pnpm run check'] }
        if (question.id === 'workspace-init-verify:web') return { id: question.id, selected: ['make verify'] }
        if (question.id.startsWith('workspace-init-setup:')) return { id: question.id, selected: [] }
        if (question.id === 'repo.start') return { id: question.id, selected: [], custom: '' }
        return { id: question.id, selected: [], custom: `answer-${question.id}` }
      }),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)

  const verifyQuestions = questions.filter(question => question.id.startsWith('workspace-init-verify:'))
  assert.deepEqual(verifyQuestions.map(question => question.id), [
    'workspace-init-verify:api',
    'workspace-init-verify:web',
  ], 'every repository slot gets its own verification candidate question')
  const apiQuestion = verifyQuestions[0]
  assert.deepEqual(apiQuestion.options.map(option => option.label), [
    'pnpm run check',
    'pnpm run test',
    'make check',
  ])
  assert.match(apiQuestion.detail, /package\.json/)
  assert.match(apiQuestion.detail, /scripts\.check/)
  assert.match(apiQuestion.detail, /相关测试入口/u)
  assert.match(apiQuestion.detail, /pnpm run test/u)
  const webQuestion = verifyQuestions[1]
  assert.ok(webQuestion.options.some(option => option.label === 'make verify'))
  assert.match(webQuestion.detail, /Makefile/u)
  assert.match(webQuestion.detail, /README\.md/u)

  const config = await readVerifyConfig(workspace)
  assert.equal(config.timing, 'each')
  assert.equal(config.repos.api.command, 'pnpm run check')
  assert.equal(config.repos.web.command, 'make verify')
  assert.ok(config.repos.api.timeoutMs > 0)
  const audit = await readVerifyAudit(workspace)
  assert.equal(audit.length, 1)
  assert.equal(audit[0].before, null)
  assert.deepEqual(audit[0].after, config)
  assert.equal(audit[0].by, String(agent.session.header.id))
  assert.match(audit[0].reason, /human confirmed/u)

  const discovery = executed.result.value.verifyDiscovery
  assert.equal(discovery.status, 'written')
  assert.deepEqual(discovery.written, ['api', 'web'])
  assert.equal(discovery.slots.find(slot => slot.slot === 'api').command, 'pnpm run check')
  assert.equal(discovery.slots.find(slot => slot.slot === 'api').candidates[0].source, 'package.json')
  assert.match(executed.text, /Verification config discovery/u)
})

test('range 1 verification discovery says when nothing was detected, writes nothing without confirmation, and accepts a human-entered command later', async () => {
  const title = 'Verify No Detection'
  const { workspace, agent } = await createWorkspace('range1-verify-undetected', title)
  await installRepoSlots(workspace, title, [
    { slot: 'docs', files: { 'README.md': '# Docs\n\nOnly prose lives here.\n' } },
    {
      slot: 'api',
      files: { 'package.json': JSON.stringify({ scripts: { check: 'node --test', test: 'node --test' } }) },
    },
  ])
  await selectRange(agent, workspace, 1)

  const questions = []
  let off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => {
        if (question.id.startsWith('workspace-init-verify:')) return { id: question.id, selected: [] }
        if (question.id.startsWith('workspace-init-setup:')) return { id: question.id, selected: [] }
        if (question.id === 'repo.start') return { id: question.id, selected: [], custom: 'make dev' }
        return { id: question.id, selected: [], custom: `answer-${question.id}` }
      }),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)

  const verifyQuestions = questions.filter(question => question.id.startsWith('workspace-init-verify:'))
  assert.deepEqual(verifyQuestions.map(question => question.id), [
    'workspace-init-verify:docs',
    'workspace-init-verify:api',
  ])
  const docsQuestion = verifyQuestions[0]
  assert.match(docsQuestion.question, /没有探测到/u)
  assert.equal(docsQuestion.options, undefined, 'no verification command is invented')
  assert.match(docsQuestion.detail, /README\.md/u)
  assert.equal(verifyQuestions[1].options.length, 2)

  assert.equal(
    await pathExists(join(workspace, '.scratch', 'verify-config.json')),
    false,
    'a skipped confirmation writes no verify-config.json',
  )
  assert.equal(
    await pathExists(join(workspace, '.scratch', 'verify-config-audit.jsonl')),
    false,
    'a skipped confirmation writes no audit record',
  )
  assert.match(executed.text, /no verification command was detected/i)
  assert.equal(executed.result.value.verifyDiscovery.status, 'skipped')
  assert.deepEqual(executed.result.value.verifyDiscovery.written, [])

  const secondQuestions = []
  off = ctx.on('user-questions/request', async (request) => {
    secondQuestions.push(...request.questions)
    return {
      answers: request.questions.map(question => {
        if (question.id === 'workspace-init-verify:docs') {
          return { id: question.id, selected: [], custom: 'node --test docs' }
        }
        if (question.id === 'workspace-init-verify:api') {
          return { id: question.id, selected: ['pnpm run check'] }
        }
        return { id: question.id, selected: [], custom: '' }
      }),
    }
  })
  let second
  try {
    second = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(second.isError, false, second.text)
  assert.deepEqual(
    secondQuestions.filter(question => question.id.startsWith('workspace-init-verify:')).map(question => question.id),
    ['workspace-init-verify:docs', 'workspace-init-verify:api'],
  )
  const config = await readVerifyConfig(workspace)
  assert.equal(config.repos.docs.command, 'node --test docs', 'a human-entered command is accepted after an explicit answer')
  assert.equal(config.repos.api.command, 'pnpm run check')
})

test('range 1 verification discovery asks only for missing slots and leaves an existing slot and timing untouched', async () => {
  const title = 'Verify Existing'
  const { workspace, agent } = await createWorkspace('range1-verify-existing', title)
  await installRepoSlots(workspace, title, [
    { slot: 'api', files: { 'package.json': JSON.stringify({ scripts: { check: 'node --test' } }) } },
    { slot: 'web', files: { 'package.json': JSON.stringify({ scripts: { check: 'vite build && node --test' } }) } },
  ])
  await mkdir(join(workspace, '.scratch'), { recursive: true })
  const existing = {
    timing: 'closeout',
    repos: { api: { command: 'human-api-command', timeoutMs: 1234 } },
  }
  await writeFile(
    join(workspace, '.scratch', 'verify-config.json'),
    `${JSON.stringify(existing, null, 2)}\n`,
    'utf8',
  )

  await selectRange(agent, workspace, 1)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => {
        if (question.id === 'workspace-init-verify:web') return { id: question.id, selected: ['pnpm run check'] }
        if (question.id.startsWith('workspace-init-setup:')) return { id: question.id, selected: [] }
        if (question.id === 'repo.start') return { id: question.id, selected: [], custom: 'make dev' }
        return { id: question.id, selected: [], custom: `answer-${question.id}` }
      }),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)

  const verifyQuestions = questions.filter(question => question.id.startsWith('workspace-init-verify:'))
  assert.deepEqual(verifyQuestions.map(question => question.id), [
    'workspace-init-verify:web',
  ], 'an existing slot is not asked again')
  const config = await readVerifyConfig(workspace)
  assert.equal(config.timing, 'closeout', 'the existing timing is preserved')
  assert.deepEqual(config.repos.api, { command: 'human-api-command', timeoutMs: 1234 })
  assert.equal(config.repos.web.command, 'pnpm run check')
  const audit = await readVerifyAudit(workspace)
  assert.equal(audit.length, 1)
  assert.equal(audit[0].before.repos.api.command, 'human-api-command')
  assert.equal(audit[0].after.repos.api.command, 'human-api-command')
  assert.equal(audit[0].after.timing, 'closeout')
  assert.equal(executed.result.value.verifyDiscovery.slots.find(slot => slot.slot === 'api').status, 'existing')
})

test('range 1 verification discovery refuses to overwrite an invalid existing verify-config.json', async () => {
  const title = 'Verify Invalid Existing'
  const { workspace, agent } = await createWorkspace('range1-verify-invalid', title)
  await installRepoSlots(workspace, title, [
    { slot: 'api', files: { 'package.json': JSON.stringify({ scripts: { check: 'node --test' } }) } },
  ])
  await mkdir(join(workspace, '.scratch'), { recursive: true })
  const invalidText = '{ not json'
  await writeFile(join(workspace, '.scratch', 'verify-config.json'), invalidText, 'utf8')

  await selectRange(agent, workspace, 1)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => {
        if (question.id.startsWith('workspace-init-setup:')) return { id: question.id, selected: [] }
        if (question.id === 'repo.start') return { id: question.id, selected: [], custom: 'make dev' }
        return { id: question.id, selected: [], custom: `answer-${question.id}` }
      }),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)
  assert.equal(
    questions.some(question => question.id.startsWith('workspace-init-verify:')),
    false,
    'no candidate is asked while the existing config is invalid',
  )
  assert.equal(
    questions.some(question => question.id.startsWith('workspace-init-setup:')),
    false,
    'no setup candidate is asked while the existing config is invalid either',
  )
  assert.equal(
    await readFile(join(workspace, '.scratch', 'verify-config.json'), 'utf8'),
    invalidText,
    'the invalid existing file is byte-for-byte unchanged',
  )
  assert.equal(await pathExists(join(workspace, '.scratch', 'verify-config-audit.jsonl')), false)
  assert.match(executed.text, /invalid/i)
  const discovery = executed.result.value.verifyDiscovery
  assert.equal(discovery.status, 'invalid-config')
  assert.deepEqual(discovery.written, [])
  assert.equal(executed.result.value.setupDiscovery.status, 'invalid-config')
  assert.deepEqual(executed.result.value.setupDiscovery.written, [])
})

test('range 1 probes environment setup conventions after verification and writes the confirmed setup through the verify-config entry', async () => {
  const title = 'Setup Discovery'
  const { workspace, agent } = await createWorkspace('range1-setup-discovery', title)
  await installRepoSlots(workspace, title, [
    {
      slot: 'api',
      files: {
        'package.json': JSON.stringify({ scripts: { check: 'node --test' }, packageManager: 'pnpm@11.5.1' }),
        '.mise.toml': '[tools]\nnode = "24.15.0"\npnpm = "11.5.1"\n',
      },
    },
    {
      slot: 'web',
      files: {
        'package.json': JSON.stringify({ scripts: { test: 'node --test' }, packageManager: 'pnpm@11.5.1' }),
      },
    },
  ])

  await selectRange(agent, workspace, 1)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => {
        if (question.id === 'workspace-init-verify:api') return { id: question.id, selected: ['pnpm run check'] }
        if (question.id === 'workspace-init-verify:web') return { id: question.id, selected: ['pnpm run test'] }
        if (question.id === 'workspace-init-setup:api') return { id: question.id, selected: ['mise install'] }
        if (question.id === 'workspace-init-setup:web') return { id: question.id, selected: ['pnpm install'] }
        if (question.id === 'repo.start') return { id: question.id, selected: [], custom: '' }
        return { id: question.id, selected: [], custom: `answer-${question.id}` }
      }),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)

  const ids = questions.map(question => question.id)
  assert.ok(ids.indexOf('workspace-init-setup:api') > ids.indexOf('workspace-init-verify:web'),
    'setup questions come after the verification-command questions')
  const setupQuestions = questions.filter(question => question.id.startsWith('workspace-init-setup:'))
  assert.deepEqual(setupQuestions.map(question => question.id), [
    'workspace-init-setup:api',
    'workspace-init-setup:web',
  ], 'every slot without a setup gets its own fixed setup question')
  assert.deepEqual(setupQuestions[0].options.map(option => option.label), ['mise install', 'pnpm install'])
  assert.match(setupQuestions[0].detail, /\.mise\.toml/u)
  assert.match(setupQuestions[0].detail, /packageManager/u)
  assert.match(setupQuestions[0].question, /task worktree/u)

  const config = await readVerifyConfig(workspace)
  assert.equal(config.repos.api.command, 'pnpm run check')
  assert.equal(config.repos.api.setup, 'mise install')
  assert.equal(config.repos.web.command, 'pnpm run test')
  assert.equal(config.repos.web.setup, 'pnpm install')

  const audit = await readVerifyAudit(workspace)
  assert.equal(audit.length, 2, 'the verification commands and the setup conventions each leave an audit record')
  assert.equal(audit[0].after.repos.api.setup, undefined)
  assert.equal(audit[1].after.repos.api.setup, 'mise install')
  assert.equal(audit[1].before.repos.api.setup, undefined)
  assert.match(audit[1].reason, /environment setup/u)
  assert.equal(audit[1].by, String(agent.session.header.id))

  const discovery = executed.result.value.setupDiscovery
  assert.equal(discovery.status, 'written')
  assert.deepEqual(discovery.written, ['api', 'web'])
  const apiReport = discovery.slots.find(slot => slot.slot === 'api')
  assert.equal(apiReport.status, 'written')
  assert.equal(apiReport.setup, 'mise install')
  assert.equal(apiReport.candidates[0].source, '.mise.toml')
  assert.equal(apiReport.candidates[1].origin, 'packageManager')
  assert.match(executed.text, /Environment setup discovery/u)
})

test('range 1 setup discovery writes nothing on a skip and says when nothing was detected', async () => {
  const title = 'Setup Skip'
  const { workspace, agent } = await createWorkspace('range1-setup-skip', title)
  await installRepoSlots(workspace, title, [
    {
      slot: 'api',
      files: {
        'package.json': JSON.stringify({ scripts: { check: 'node --test' }, packageManager: 'npm@10.0.0' }),
      },
    },
    { slot: 'docs', files: { 'README.md': '# Docs\n\nOnly prose lives here.\n' } },
  ])

  await selectRange(agent, workspace, 1)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => {
        if (question.id === 'workspace-init-verify:api') return { id: question.id, selected: ['pnpm run check'] }
        if (question.id.startsWith('workspace-init-verify:')) return { id: question.id, selected: [] }
        if (question.id.startsWith('workspace-init-setup:')) return { id: question.id, selected: [] }
        if (question.id === 'repo.start') return { id: question.id, selected: [], custom: '' }
        return { id: question.id, selected: [], custom: `answer-${question.id}` }
      }),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)

  const setupQuestions = questions.filter(question => question.id.startsWith('workspace-init-setup:'))
  assert.deepEqual(setupQuestions.map(question => question.id), [
    'workspace-init-setup:api',
    'workspace-init-setup:docs',
  ])
  assert.deepEqual(setupQuestions[0].options.map(option => option.label), ['npm install'])
  assert.match(setupQuestions[1].question, /没有探测到/u)
  assert.equal(setupQuestions[1].options, undefined, 'no setup command is invented')

  const config = await readVerifyConfig(workspace)
  assert.equal(config.repos.api.command, 'pnpm run check')
  assert.equal('setup' in config.repos.api, false, 'a skipped setup writes no setup field')
  assert.equal(config.repos.docs, undefined)
  const audit = await readVerifyAudit(workspace)
  assert.equal(audit.length, 1, 'the skipped setup append no audit record')
  assert.equal(audit[0].after.repos.api.setup, undefined)

  const discovery = executed.result.value.setupDiscovery
  assert.equal(discovery.status, 'skipped')
  assert.deepEqual(discovery.written, [])
  const apiReport = discovery.slots.find(slot => slot.slot === 'api')
  assert.equal(apiReport.status, 'skipped')
  assert.deepEqual(apiReport.candidates.map(candidate => candidate.command), ['npm install'])
  const docsReport = discovery.slots.find(slot => slot.slot === 'docs')
  assert.equal(docsReport.status, 'not-detected')
  assert.deepEqual(docsReport.candidates, [])
})

test('range 1 setup discovery leaves existing setup untouched and a setup-only slot still gets its verification question', async () => {
  const title = 'Setup Existing'
  const { workspace, agent } = await createWorkspace('range1-setup-existing', title)
  await installRepoSlots(workspace, title, [
    {
      slot: 'api',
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
    timing: 'closeout',
    repos: {
      api: { command: 'human-api-command', timeoutMs: 1234, setup: 'human setup command' },
      web: { setup: 'uv sync' },
    },
  }
  await writeFile(
    join(workspace, '.scratch', 'verify-config.json'),
    `${JSON.stringify(existing, null, 2)}\n`,
    'utf8',
  )

  await selectRange(agent, workspace, 1)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => {
        if (question.id === 'workspace-init-verify:web') return { id: question.id, selected: ['pnpm run check'] }
        if (question.id.startsWith('workspace-init-setup:')) return { id: question.id, selected: [] }
        if (question.id === 'repo.start') return { id: question.id, selected: [], custom: 'make dev' }
        return { id: question.id, selected: [], custom: `answer-${question.id}` }
      }),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)

  assert.deepEqual(
    questions.filter(question => question.id.startsWith('workspace-init-verify:')).map(question => question.id),
    ['workspace-init-verify:web'],
    'an existing command is not asked again, while a setup-only slot still needs its verification command',
  )
  assert.equal(
    questions.some(question => question.id.startsWith('workspace-init-setup:')),
    false,
    'a slot that already has a setup convention is not asked again',
  )

  const config = await readVerifyConfig(workspace)
  assert.equal(config.timing, 'closeout', 'the existing timing is preserved')
  assert.deepEqual(config.repos.api, existing.repos.api, 'the existing setup is never overwritten')
  assert.equal(config.repos.web.command, 'pnpm run check')
  assert.equal(config.repos.web.setup, 'uv sync', 'the setup confirmed earlier survives the verification write')
  const audit = await readVerifyAudit(workspace)
  assert.equal(audit.length, 1)
  assert.equal(audit[0].before.repos.web.setup, 'uv sync')
  assert.equal(audit[0].after.repos.web.setup, 'uv sync')

  const discovery = executed.result.value.setupDiscovery
  assert.equal(discovery.status, 'existing')
  assert.deepEqual(discovery.written, [])
  assert.equal(discovery.slots.find(slot => slot.slot === 'api').status, 'existing')
  assert.equal(discovery.slots.find(slot => slot.slot === 'web').status, 'existing')
})

test('range 1 skips verification cards covered by the profile and a setup-only write keeps the profile commands and timing', async () => {
  const title = 'Setup Profile Fallback'
  const { workspace, agent } = await createWorkspace('range1-setup-profile-fallback', title)
  await installRepoSlots(workspace, title, [
    {
      slot: 'profiled',
      files: {
        'package.json': JSON.stringify({ scripts: { check: 'node --test' }, packageManager: 'pnpm@11.5.1' }),
        '.mise.toml': '[tools]\nnode = "24.15.0"\n',
      },
    },
  ])

  await selectRange(agent, workspace, 1)
  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => {
        if (question.id === 'workspace-init-setup:profiled') {
          return { id: question.id, selected: ['mise install'] }
        }
        if (question.id.startsWith('workspace-init-verify:')) {
          return { id: question.id, selected: [] }
        }
        if (question.id === 'repo.start') return { id: question.id, selected: [], custom: '' }
        return { id: question.id, selected: [], custom: `answer-${question.id}` }
      }),
    }
  })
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
    'the profile verify command covers the slot, so no verification-command card is asked',
  )
  assert.deepEqual(
    ids.filter(id => id.startsWith('workspace-init-setup:')),
    ['workspace-init-setup:profiled'],
    'the setup card is still asked after the verification step is skipped',
  )
  assert.equal(executed.result.value.verifyDiscovery.status, 'existing')
  assert.deepEqual(executed.result.value.verifyDiscovery.written, [])

  const config = await readVerifyConfig(workspace)
  assert.equal(config.repos.profiled.setup, 'mise install')
  assert.equal(config.repos.profiled.command, undefined,
    'the confirmed setup is written without inventing or copying a verification command')

  const resolved = await verifyConfigModule.resolveWorkspaceVerifyConfig({
    workspace,
    profile: PROFILE_VERIFY,
  })
  assert.equal(resolved.source, 'profile',
    'the setup-only Workspace file does not suppress the profile verify config')
  assert.deepEqual(resolved.config, PROFILE_VERIFY,
    'the profile command and its closeout timing remain effective')

  const visibleWithProfile = await verifyConfigModule.readWorkspaceVerifyVisibility({
    workspace,
    profile: PROFILE_VERIFY,
  })
  assert.equal(visibleWithProfile.status, 'configured')
  assert.equal(visibleWithProfile.source, 'profile')
  const visibleWithoutProfile = await verifyConfigModule.readWorkspaceVerifyVisibility({ workspace })
  assert.equal(visibleWithoutProfile.status, 'unconfigured',
    'with no profile commands the setup-only file is unconfigured, not configured-but-not-configured')
})


test('range 1 materializes a partially covering profile when the remaining slot is confirmed', async () => {
  const title = 'Partial Profile Verify'
  const { workspace, agent } = await createWorkspace('range1-partial-profile-verify', title)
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

  await selectRange(agent, workspace, 1)
  const verifyQuestions = []
  const off = ctx.on('user-questions/request', async (request) => {
    verifyQuestions.push(...request.questions.filter(question => question.id.startsWith('workspace-init-verify:')))
    return {
      answers: request.questions.map(question => {
        if (question.id === 'workspace-init-verify:web') return { id: question.id, selected: ['pnpm run check'] }
        if (question.id.startsWith('workspace-init-verify:')) return { id: question.id, selected: [] }
        if (question.id.startsWith('workspace-init-setup:')) return { id: question.id, selected: [] }
        if (question.id === 'repo.start') return { id: question.id, selected: [], custom: '' }
        return { id: question.id, selected: [], custom: `answer-${question.id}` }
      }),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, agent, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)

  assert.deepEqual(
    verifyQuestions.map(question => question.id),
    ['workspace-init-verify:web'],
    'the profile-covered slot is not asked; only the remaining slot gets a verification card',
  )
  const discovery = executed.result.value.verifyDiscovery
  assert.equal(discovery.status, 'written')
  assert.deepEqual(discovery.written, ['web'])
  assert.equal(discovery.slots.find(report => report.slot === 'profiled').status, 'existing')

  const config = await readVerifyConfig(workspace)
  assert.equal(config.timing, 'closeout', 'the profile timing is materialized with the confirmation')
  assert.deepEqual(config.repos.profiled, PROFILE_VERIFY.repos.profiled,
    'the profile-covered command and timeoutMs are materialized into the Workspace file')
  assert.equal(config.repos.web.command, 'pnpm run check')

  const resolved = await verifyConfigModule.resolveWorkspaceVerifyConfig({ workspace, profile: PROFILE_VERIFY })
  assert.equal(resolved.source, 'workspace')
  if (resolved.source !== 'workspace') throw new Error('expected the written Workspace file to win')
  assert.equal(resolved.config.timing, 'closeout')
  assert.deepEqual(resolved.config.repos.profiled, PROFILE_VERIFY.repos.profiled)
  assert.equal(resolved.config.repos.web.command, 'pnpm run check')

  const audit = await readVerifyAudit(workspace)
  assert.equal(audit.length, 1)
  assert.equal(audit[0].before, null)
  assert.deepEqual(audit[0].after, config)
})
