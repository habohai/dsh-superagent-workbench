import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const CONTEXT_TOOL = 'superagent_context'
const BRIEF_TOOL = 'superagent_context_brief'
const BRIEF_SOURCE = 'superagent-context-brief'

let host
let ctx
let adapterDispose
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  // create / import / migrate now bind a fresh Domain Lead Session whose
  // queued handover prompt runs the profile's fake model.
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

async function newAgent(sessionId, cwd, meta = {}) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd, ...meta },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

async function createBoundWorkspace(label) {
  const base = await freshDir(label)
  const workspacePath = join(base, 'feat-brief')
  const initiator = await newAgent(`${label}-main`, base)
  const created = await callTool(ctx, initiator, WORKSPACE_TOOL, {
    action: 'create',
    path: workspacePath,
    title: `${label} Brief Workspace`,
  })
  assert.equal(created.isError, false, created.text)
  const root = await realpath(workspacePath)
  // The initiator is not bound: the Host bound a fresh Domain Lead, and the
  // brief belongs to that Session.
  const planningSessionId = created.result.value.workspace.planningSessionId
  assert.ok(planningSessionId)
  assert.notEqual(planningSessionId, `${label}-main`)
  const agent = ctx.agents.get(planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  return { agent, initiator, root, base }
}

async function briefMessages(agent) {
  const events = await agent.session.readEvents()
  return events
    .filter(event => event.type === 'agent/inbox/spliced')
    .flatMap(event => event.data.inserted)
    .filter(message => message.source.kind === BRIEF_SOURCE)
}

function messageText(message) {
  return message.content.map(block => block.text ?? '').join('')
}

function estimateBriefTokens(text) {
  return ctx.tokenMeter.estimateMessage({
    id: 'brief-budget-check',
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function record(overrides = {}) {
  return {
    id: 'ctx-brief-001',
    date: '2026-12-15',
    author: 'user',
    origin: 'human-confirmed',
    status: 'confirmed',
    scope: [{ kind: 'repo', value: 'repo-a' }],
    statement: 'A durable decision.',
    ...overrides,
  }
}

function ledgerRecordLines(input) {
  const scope = input.scope ?? [{ kind: 'repo', value: 'repo-a' }]
  return [
    `<!-- superagent:context-record ${input.id} -->`,
    `## ${input.id}`,
    '',
    `- **Id**: ${input.id}`,
    `- **Date**: ${input.date}`,
    `- **Author**: ${input.author ?? 'user'}`,
    `- **Origin**: ${input.origin ?? 'human-confirmed'}`,
    `- **Status**: ${input.status ?? 'confirmed'}`,
    '- **Scope**:',
    ...scope.map(entry => `  - ${entry.kind}: ${entry.value}`),
    `- **Statement**: ${input.statement}`,
    '- **Open questions**: (none)',
    `- **Supersedes**: ${input.supersedes?.length ? input.supersedes.join(', ') : '(none)'}`,
    `- **Superseded by**: ${input.supersededBy ?? '(none)'}`,
    '- **Links**: (none)',
  ]
}

async function writeContextLedger(root, records) {
  await mkdir(join(root, 'docs', 'notes'), { recursive: true })
  const lines = ['# Context Records', '']
  for (const [index, input] of records.entries()) {
    lines.push(...ledgerRecordLines(input))
    if (index < records.length - 1) lines.push('')
  }
  await writeFile(join(root, 'docs', 'notes', 'context.md'), `${lines.join('\n')}\n`, 'utf8')
}

async function createPreparedWorkspace(label, options = {}) {
  const base = await freshDir(label)
  const workspacePath = join(base, 'feat-brief')
  await createWorkbenchWorkspace(workspacePath, {
    title: options.title ?? 'Prepared Workspace',
    ...(options.repos === undefined ? {} : { repos: options.repos }),
  })
  const root = await realpath(workspacePath)
  if (options.records !== undefined) await writeContextLedger(root, options.records)
  return { base, root, workspacePath }
}

test('creating a Workspace injects one logged brief into the bound Domain Lead', async () => {
  const { agent, root } = await createBoundWorkspace('brief-create')
  const messages = await briefMessages(agent)
  assert.equal(messages.length, 1, 'exactly one brief is injected')
  const [message] = messages
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, BRIEF_SOURCE)
  assert.equal(message.source.workspaceRoot, root)
  const text = messageText(message)
  assert.match(text, /Workspace: brief-create Brief Workspace/)
  assert.ok(text.includes(root), 'brief names the Workspace path')
  assert.match(text, /Key docs: .*AGENTS\.md/u)
  assert.match(text, /Key docs: .*WORKSPACE\.md/u)
  assert.match(text, /Key docs: .*GLOSSARY\.md/u)
  assert.match(text, /Docs index: WORKSPACE\.md/)
  assert.match(text, /Context ledger \(full records\): docs\/notes\/context\.md/)
  assert.match(text, /Repos: none/)
  assert.doesNotMatch(text, /Confirmed decisions/)
  assert.doesNotMatch(text, /Pending questions/)
  assert.ok(estimateBriefTokens(text) <= 500, 'brief stays within the 500-token budget')
  assert.equal(ctx.workingDirectory.get(agent.session), root, 'injection does not change the working directory')
  // The new Domain Lead is also woken once by the Host's queued handover
  // prompt; the brief itself is a logged inbox message, not a wake.
  assert.ok(message.id, 'the injected brief is a durable inbox message')
})

test('the on-demand brief shows confirmed and pending areas with origin, omits superseded records and PR state', async () => {
  const { agent, root } = await createBoundWorkspace('brief-filter')
  await mkdir(join(root, 'docs', 'pr', '123'), { recursive: true })
  await writeFile(join(root, 'docs', 'pr', '123', 'review-agent.md'), 'PR STATUS: merged\n', 'utf8')

  const add = (input) => callTool(ctx, agent, CONTEXT_TOOL, record(input))
  for (const input of [
    {
      id: 'ctx-brief-001',
      date: '2026-12-01',
      statement: 'Confirmed decision alpha.',
    },
    {
      id: 'ctx-brief-002',
      date: '2026-12-02',
      origin: 'human-confirmed',
      status: 'pending',
      statement: 'Human pending question beta.',
    },
    {
      id: 'ctx-brief-003',
      date: '2026-12-03',
      author: 'agent',
      origin: 'agent-inferred',
      status: 'pending',
      statement: 'Agent pending question gamma.',
    },
    {
      id: 'ctx-brief-004',
      date: '2026-12-04',
      statement: 'Superseded decision delta.',
    },
    {
      id: 'ctx-brief-005',
      date: '2026-12-05',
      statement: 'Replacement decision epsilon.',
      supersedes: ['ctx-brief-004'],
    },
  ]) {
    const result = await add(input)
    assert.equal(result.isError, false, result.text)
  }

  const brief = await callTool(ctx, agent, BRIEF_TOOL, {})
  assert.equal(brief.isError, false, brief.text)
  const text = brief.text
  assert.match(text, /Confirmed decisions \(human-confirmed only\):/)
  assert.match(text, /Pending questions \(with origin\):/)
  assert.ok(text.includes('- ctx-brief-001 [confirmed, human-confirmed] Confirmed decision alpha.'))
  assert.ok(text.includes('- ctx-brief-005 [confirmed, human-confirmed] Replacement decision epsilon.'))
  assert.ok(text.includes('- ctx-brief-002 [pending, human-confirmed] Human pending question beta.'))
  assert.ok(text.includes('- ctx-brief-003 [pending, agent-inferred] Agent pending question gamma.'))
  assert.equal(text.includes('ctx-brief-004'), false, 'superseded records do not appear')
  assert.equal(text.includes('Superseded decision delta'), false)
  const confirmedSection = text.slice(
    text.indexOf('Confirmed decisions (human-confirmed only):'),
    text.indexOf('Pending questions (with origin):'),
  )
  assert.equal(
    confirmedSection.includes('ctx-brief-003'),
    false,
    'agent-inferred records never enter the confirmed area',
  )
  assert.doesNotMatch(text, /PR STATUS|review-agent|pr\/123/u, 'PR state is never included')
  assert.ok(estimateBriefTokens(text) <= 500)
  const injections = await briefMessages(agent)
  assert.equal(injections.length, 1, 'reading the brief on demand does not inject again')
})

test('the brief shows at most the five most recent records, newest first', async () => {
  const { agent } = await createBoundWorkspace('brief-recent')
  const ids = Array.from({ length: 7 }, (_, index) => `ctx-recent-00${index + 1}`)
  for (const [index, id] of ids.entries()) {
    const result = await callTool(ctx, agent, CONTEXT_TOOL, record({
      id,
      date: `2026-12-0${index + 1}`,
      statement: `Decision number ${index + 1}.`,
    }))
    assert.equal(result.isError, false, result.text)
  }
  const brief = await callTool(ctx, agent, BRIEF_TOOL, {})
  assert.equal(brief.isError, false, brief.text)
  const text = brief.text
  assert.equal(text.includes('ctx-recent-001'), false)
  assert.equal(text.includes('ctx-recent-002'), false)
  const shown = [...text.matchAll(/^- (ctx-recent-\d+) /gmu)].map(match => match[1])
  assert.deepEqual(shown, [
    'ctx-recent-007',
    'ctx-recent-006',
    'ctx-recent-005',
    'ctx-recent-004',
    'ctx-recent-003',
  ])
  assert.ok(estimateBriefTokens(text) <= 500)
})

test('entering an existing uninitialized Workspace injects the current brief with repositories and branches', async () => {
  const base = await freshDir('brief-enter')
  const workspacePath = join(base, 'feat-brief')
  await createWorkbenchWorkspace(workspacePath, {
    title: 'Entered Workspace',
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/indexed' }],
  })
  const root = await realpath(workspacePath)
  execFileSync('git', ['checkout', '-q', '-b', 'feature/current'], { cwd: join(root, 'repo-a') })
  const agent = await newAgent('brief-enter-main', base)

  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspacePath })
  assert.equal(entered.isError, false, entered.text)
  const messages = await briefMessages(agent)
  assert.equal(messages.length, 1)
  const [message] = messages
  assert.equal(message.source.kind, BRIEF_SOURCE)
  assert.equal(message.source.workspaceRoot, root)
  const text = messageText(message)
  assert.match(text, /Workspace: Entered Workspace/)
  assert.match(text, /Repos: repo-a@feature\/current/u, 'the brief shows the current branch')
  assert.equal(text.includes('feature/indexed'), false)
  assert.doesNotMatch(text, /Confirmed decisions|Pending questions/u)
  await assert.rejects(stat(join(root, 'docs', 'notes', 'context.md')), { code: 'ENOENT' })
  assert.ok(estimateBriefTokens(text) <= 500)
})

test('many documents do not overflow the brief; key docs and the complete index pointer stay bounded', async () => {
  const { base, root } = await createPreparedWorkspace('brief-docs', {
    title: 'Many Docs Workspace',
  })
  await mkdir(join(root, 'docs', 'pr', '999'), { recursive: true })
  await writeFile(join(root, 'docs', 'pr', '999', 'review-agent.md'), 'PR STATUS: merged\n', 'utf8')
  for (let index = 1; index <= 40; index += 1) {
    await writeFile(join(root, 'docs', `bulk-${String(index).padStart(2, '0')}.md`), `# Bulk ${index}\n`, 'utf8')
  }
  await writeFile(join(root, 'docs', 'prd.md'), '# PRD\n', 'utf8')
  await writeFile(join(root, 'docs', 'design.md'), '# Design\n', 'utf8')
  const agent = await newAgent('brief-docs-main', base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: root })
  assert.equal(entered.isError, false, entered.text)
  const text = messageText((await briefMessages(agent))[0])
  assert.ok(estimateBriefTokens(text) <= 500)
  assert.match(text, /Key docs: .*docs\/prd\.md/u)
  assert.match(text, /Key docs: .*docs\/design\.md/u)
  assert.match(text, /Docs index: WORKSPACE\.md/u)
  assert.equal(text.includes('bulk-01.md'), false)
  assert.equal(text.includes('pr/999'), false)
})

test('an over-budget brief drops the oldest records first while keeping the docs detail and pointers', async () => {
  const records = Array.from({ length: 5 }, (_, index) => ({
    id: `ctx-budget-00${index + 1}`,
    date: `2026-12-0${index + 1}`,
    statement: `Budget decision ${index + 1} ${'x'.repeat(320)} END-${index + 1}`,
  }))
  const { base, root } = await createPreparedWorkspace('brief-budget-records', {
    title: 'Budget Records',
    records,
  })
  const agent = await newAgent('brief-budget-records-main', base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: root })
  assert.equal(entered.isError, false, entered.text)
  const messages = await briefMessages(agent)
  assert.equal(messages.length, 1)
  const text = messageText(messages[0])
  assert.ok(estimateBriefTokens(text) <= 500, 'the fitted brief stays within budget')
  assert.equal(text.includes('ctx-budget-001'), false, 'the oldest record is dropped first')
  assert.ok(text.includes('ctx-budget-005'), 'the newest record is kept')
  assert.match(text, /Key docs: /u, 'docs detail survives while older records are being dropped')
  assert.match(text, /Docs index: WORKSPACE\.md/u)
  assert.match(text, /Context ledger \(full records\): docs\/notes\/context\.md/u)
  assert.ok(estimateBriefTokens(text) <= 500)

  const onDemand = await callTool(ctx, agent, BRIEF_TOOL, {})
  assert.equal(onDemand.isError, false, onDemand.text)
  assert.equal(onDemand.text, text, 'the on-demand tool returns the same fitted brief')
})

test('an over-budget brief compresses docs detail before truncating the remaining record body', async () => {
  const { base, root } = await createPreparedWorkspace('brief-budget-docs', {
    title: 'Budget Docs',
  })
  // Size the record body against the actual Workspace root so the full brief
  // is over budget only because of the key-docs line, no matter which
  // worktree path the Host test runs from. A single-text-block message is
  // estimated as ceil(chars / 4) + 8 tokens, so 1968 characters is the
  // 500-token text ceiling.
  const docsLine = 'Key docs: AGENTS.md, WORKSPACE.md, GLOSSARY.md'
  const recordHead = '- ctx-docfit-001 [confirmed, human-confirmed] '
  const fixedLines = [
    '[superagent context brief] Not authorization or a task assignment.',
    'Workspace: Budget Docs',
    `Root: ${root}`,
    'Repos: none',
    docsLine,
    'Docs index: WORKSPACE.md',
    'Context ledger (full records): docs/notes/context.md',
    'Confirmed decisions (human-confirmed only):',
  ]
  const baseWithDocs = [...fixedLines, recordHead].join('\n').length + 1
  const baseWithoutDocs = baseWithDocs - (docsLine.length + 1)
  const maxBriefTextChars = (500 - 8) * 4
  const statementLength = maxBriefTextChars - baseWithoutDocs
  assert.ok(statementLength > 18, 'test root leaves room for the sized record body')
  const statement = `BODYSTART-${'y'.repeat(statementLength - 18)}-BODYEND`
  await writeContextLedger(root, [{
    id: 'ctx-docfit-001',
    date: '2026-12-01',
    statement,
  }])
  const agent = await newAgent('brief-budget-docs-main', base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: root })
  assert.equal(entered.isError, false, entered.text)
  const text = messageText((await briefMessages(agent))[0])
  assert.ok(estimateBriefTokens(text) <= 500)
  assert.equal(text.includes('Key docs:'), false, 'key-doc detail is compressed first')
  assert.ok(text.includes(statement), 'the record body stays intact when dropping docs detail is enough')
  assert.match(text, /Docs index: WORKSPACE\.md/u)
  assert.match(text, /Context ledger \(full records\): docs\/notes\/context\.md/u)
})

test('an over-budget brief truncates the remaining record body but keeps id, status, origin, and pointers', async () => {
  const { base, root } = await createPreparedWorkspace('brief-budget-body', {
    title: 'Budget Body',
    records: [{
      id: 'ctx-bodyfit-001',
      date: '2026-12-01',
      statement: `BODYLONG-${'z'.repeat(4000)}-BODYEND`,
    }],
  })
  const agent = await newAgent('brief-budget-body-main', base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: root })
  assert.equal(entered.isError, false, entered.text)
  const text = messageText((await briefMessages(agent))[0])
  assert.ok(estimateBriefTokens(text) <= 500)
  assert.match(text, /Confirmed decisions \(human-confirmed only\):/u)
  assert.match(text, /- ctx-bodyfit-001 \[confirmed, human-confirmed\] /u)
  assert.match(text, /…/u, 'the long record body is marked as truncated')
  assert.equal(text.includes('-BODYEND'), false)
  assert.equal(text.includes('Key docs:'), false)
  assert.match(text, /Docs index: WORKSPACE\.md/u)
  assert.match(text, /Context ledger \(full records\): docs\/notes\/context\.md/u)
})

test('the brief is injected at most once per (Session, Workspace) pair', async () => {
  const { agent, root: rootA, base } = await createBoundWorkspace('brief-unique')
  assert.equal((await briefMessages(agent)).length, 1)

  const secondPath = join(base, 'feat-second')
  const createdB = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'create',
    path: secondPath,
    title: 'Second Brief Workspace',
  })
  assert.equal(createdB.isError, false, createdB.text)
  const rootB = await realpath(secondPath)
  const leadBId = createdB.result.value.workspace.planningSessionId
  assert.ok(leadBId)
  assert.notEqual(leadBId, agent.session.header.id, 'the second Workspace gets its own Domain Lead')
  const leadB = ctx.agents.get(leadBId)
  assert.ok(leadB)
  await waitIdle(leadB)
  assert.equal((await briefMessages(agent)).length, 1, 'creating another Workspace does not inject into this Session')
  const messagesB = await briefMessages(leadB)
  assert.equal(messagesB.length, 1, 'the second Workspace gets its own brief')
  assert.equal(messagesB[0].source.workspaceRoot, rootB)

  const reentered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: rootA })
  assert.equal(reentered.isError, false, reentered.text)
  assert.equal((await briefMessages(agent)).length, 1, 're-entering the same Workspace does not inject again')
})

test('the logged brief survives a Host restart and resume without reinjection', async () => {
  const firstHost = await openRealHost({ keepHome: true })
  let root
  let leadSessionId
  try {
    const firstCtx = firstHost.ctx
    const pluginModule = await import(pathToFileURL(join(firstHost.workspace, 'lib', 'index.js')).href)
    await firstCtx.plugin(pluginModule, pluginModule.Config({}))
    const base = await mkdtemp(join(firstHost.home, 'brief-restart-'))
    const workspacePath = join(base, 'feat-brief')
    const handle = await firstCtx.agents.create({
      sessionId: 'brief-restart-main',
      meta: { cwd: base },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    try {
      const created = await callTool(firstCtx, handle.agent, WORKSPACE_TOOL, {
        action: 'create',
        path: workspacePath,
        title: 'Restart Workspace',
      })
      assert.equal(created.isError, false, created.text)
      root = await realpath(workspacePath)
      leadSessionId = created.result.value.workspace.planningSessionId
      assert.ok(leadSessionId, 'create bound a Domain Lead')
      assert.notEqual(leadSessionId, 'brief-restart-main')
      const lead = firstCtx.agents.get(leadSessionId)
      assert.ok(lead)
      await waitIdle(lead)
      const before = await briefMessages(lead)
      assert.equal(before.length, 1)
      assert.equal(before[0].source.workspaceRoot, root)
      await firstCtx.sessionPersistence.flush()
    } finally {
      await handle.dispose()
    }
  } finally {
    await firstHost.close()
  }

  const secondHost = await openRealHost({ home: firstHost.home })
  try {
    const secondCtx = secondHost.ctx
    const pluginModule = await import(pathToFileURL(join(secondHost.workspace, 'lib', 'index.js')).href)
    await secondCtx.plugin(pluginModule, pluginModule.Config({}))
    const resumed = await secondCtx.agents.resume({
      resumeSessionId: leadSessionId,
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    try {
      const messages = await briefMessages(resumed.agent)
      assert.equal(messages.length, 1, 'resume does not inject a second brief')
      assert.equal(messages[0].source.kind, BRIEF_SOURCE)
      assert.equal(messages[0].source.workspaceRoot, root)
      assert.equal(secondCtx.workingDirectory.get(resumed.agent.session), root)
      const onDemand = await callTool(secondCtx, resumed.agent, BRIEF_TOOL, {})
      assert.equal(onDemand.isError, false, onDemand.text)
      assert.match(onDemand.text, /Workspace: Restart Workspace/)
      assert.equal((await briefMessages(resumed.agent)).length, 1)
    } finally {
      await resumed.dispose()
    }
  } finally {
    await secondHost.close()
  }
})

test('Workers and non-bound Sessions never receive the brief or its read-only tool', async () => {
  const { agent: main, root, base } = await createBoundWorkspace('brief-worker')
  assert.ok(
    ctx.tools.getAll(main).some(entry => entry.name === BRIEF_TOOL),
    'the bound Domain Lead sees the brief tool',
  )

  const worker = await newAgent('brief-worker-agent', root, { origin: 'subagent' })
  assert.equal((await briefMessages(worker)).length, 0, 'a Worker never receives a brief')
  assert.equal(
    ctx.tools.getAll(worker).some(entry => entry.name === BRIEF_TOOL),
    false,
    'a Worker tool list never contains the brief tool',
  )
  const workerCall = await callTool(ctx, worker, BRIEF_TOOL, {})
  assert.equal(workerCall.isError, true)
  assert.match(workerCall.text, /unknown tool|Worker|subagent/i)

  const other = await newAgent('brief-other-normal', root)
  assert.equal((await briefMessages(other)).length, 0, 'a non-bound normal Session receives no brief')
  assert.equal(
    ctx.tools.getAll(other).some(entry => entry.name === BRIEF_TOOL),
    false,
    'an ordinary unbound Session sees no Superagent plugin tools',
  )
  const otherCall = await callTool(ctx, other, BRIEF_TOOL, {})
  assert.equal(otherCall.isError, true)
  assert.match(otherCall.text, /ordinary unbound Session|not available|unavailable/i)

  const outsider = await newAgent('brief-outsider', base)
  assert.equal((await briefMessages(outsider)).length, 0)
  assert.equal(
    ctx.tools.getAll(outsider).some(entry => entry.name === BRIEF_TOOL),
    false,
    'a normal Session outside a Workspace also sees no Superagent plugin tools',
  )
  const outsiderCall = await callTool(ctx, outsider, BRIEF_TOOL, {})
  assert.equal(outsiderCall.isError, true)
  assert.match(outsiderCall.text, /ordinary unbound Session|not available|unavailable/i)
})

test('a Worker Session that existed before the plugin loaded also has the brief tool hidden and denied', async () => {
  const otherHost = await openRealHost()
  try {
    const base = await mkdtemp(join(otherHost.home, 'brief-preworker-'))
    const workspacePath = join(base, 'feat-preworker')
    await createWorkbenchWorkspace(workspacePath, { title: 'Pre Worker' })
    const root = await realpath(workspacePath)
    const agentOptions = { provider: 'deepseek-official', model: 'deepseek-flash' }
    const mainHandle = await otherHost.ctx.agents.create({
      sessionId: 'brief-preworker-main',
      meta: { cwd: base },
      agentOptions,
    })
    const workerHandle = await otherHost.ctx.agents.create({
      sessionId: 'brief-preworker-worker',
      meta: { cwd: root, origin: 'subagent' },
      agentOptions,
    })
    try {
      const pluginModule = await import(pathToFileURL(join(otherHost.workspace, 'lib', 'index.js')).href)
      await otherHost.ctx.plugin(pluginModule, pluginModule.Config({}))
      const entered = await callTool(otherHost.ctx, mainHandle.agent, WORKSPACE_TOOL, {
        action: 'enter',
        path: workspacePath,
      })
      assert.equal(entered.isError, false, entered.text)
      assert.equal((await briefMessages(mainHandle.agent)).length, 1)
      assert.equal((await briefMessages(workerHandle.agent)).length, 0)
      assert.equal(
        otherHost.ctx.tools.getAll(workerHandle.agent).some(entry => entry.name === BRIEF_TOOL),
        false,
        'a pre-existing Worker tool list never contains the brief tool',
      )
      const rejected = await callTool(otherHost.ctx, workerHandle.agent, BRIEF_TOOL, {})
      assert.equal(rejected.isError, true)
      assert.match(rejected.text, /unknown tool|Worker|subagent/i)
    } finally {
      await workerHandle.dispose()
      await mainHandle.dispose()
    }
  } finally {
    await otherHost.close()
  }
})

test('a legacy agent-inferred supersession keeps the human-confirmed decision and is flagged', async () => {
  const { base, root } = await createPreparedWorkspace('brief-legacy', {
    title: 'Legacy Workspace',
    records: [
      {
        id: 'ctx-legacy-a',
        date: '2026-12-01',
        status: 'superseded',
        supersededBy: 'ctx-legacy-b',
        statement: 'Legacy human decision A.',
      },
      {
        id: 'ctx-legacy-b',
        date: '2026-12-02',
        origin: 'agent-inferred',
        status: 'pending',
        supersedes: ['ctx-legacy-a'],
        statement: 'Legacy inferred question B.',
      },
      {
        id: 'ctx-legacy-a2',
        date: '2026-12-03',
        status: 'superseded',
        supersededBy: 'ctx-legacy-b2',
        statement: 'Human decision A2.',
      },
      {
        id: 'ctx-legacy-b2',
        date: '2026-12-04',
        origin: 'human-confirmed',
        status: 'confirmed',
        supersedes: ['ctx-legacy-a2'],
        statement: 'Human replacement B2.',
      },
    ],
  })
  const agent = await newAgent('brief-legacy-main', base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: root })
  assert.equal(entered.isError, false, entered.text)
  const text = messageText((await briefMessages(agent))[0])
  assert.ok(text.includes('- ctx-legacy-a [confirmed, human-confirmed] Legacy human decision A.'))
  assert.ok(text.includes('- ctx-legacy-b [pending, agent-inferred] Legacy inferred question B.'))
  assert.ok(text.includes('- ctx-legacy-b2 [confirmed, human-confirmed] Human replacement B2.'))
  assert.equal(text.includes('ctx-legacy-a2'), false, 'a human-confirmed supersession still hides the old record')
  assert.ok(text.includes(
    'Legacy flag: ctx-legacy-a was marked superseded by ctx-legacy-b (agent-inferred); treated as an active human-confirmed decision.',
  ))
  const confirmedSection = text.slice(
    text.indexOf('Confirmed decisions (human-confirmed only):'),
    text.indexOf('Pending questions (with origin):'),
  )
  assert.ok(confirmedSection.includes('ctx-legacy-a'))
  assert.equal(confirmedSection.includes('- ctx-legacy-b [pending'), false)
  assert.ok(estimateBriefTokens(text) <= 500)
})
