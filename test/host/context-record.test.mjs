import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callTool,
  createWorkbenchWorkspace,
  snapshotDirectory,
} from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const CONTEXT_TOOL = 'superagent_context'

let host
let ctx
let adapterDispose
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  // create / import / migrate bind a fresh Domain Lead whose handover prompt
  // runs the profile's fake model.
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
  return freshDirFor(host.home, label)
}

async function freshDirFor(home, label) {
  return mkdtemp(join(home, `${label}-`))
}

async function createBoundWorkspace(label) {
  const base = await freshDir(label)
  const workspacePath = join(base, 'feat-context')
  const initiator = await newAgent(`${label}-main`, base)
  const created = await callTool(ctx, initiator, WORKSPACE_TOOL, {
    action: 'create',
    path: workspacePath,
    title: `${label} Context Workspace`,
  })
  assert.equal(created.isError, false, created.text)
  const planningSessionId = created.result.value.workspace.planningSessionId
  assert.ok(planningSessionId)
  assert.notEqual(planningSessionId, `${label}-main`)
  const agent = ctx.agents.get(planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  return { agent, initiator, root: await realpath(workspacePath), base }
}

function record(overrides = {}) {
  return {
    id: 'ctx-2026-12-15-001',
    date: '2026-12-15',
    author: 'user',
    origin: 'human-confirmed',
    status: 'confirmed',
    scope: [{ kind: 'repo', value: 'repo-a' }],
    statement: 'A durable decision.',
    ...overrides,
  }
}

test('the bound Domain Lead appends a context record with all required fields', async () => {
  const { agent, root } = await createBoundWorkspace('context-append')
  const ledgerPath = join(root, 'docs', 'notes', 'context.md')
  await assert.rejects(stat(ledgerPath), { code: 'ENOENT' })

  const result = await callTool(ctx, agent, CONTEXT_TOOL, record({
    scope: [
      { kind: 'repo', value: 'repo-a' },
      { kind: 'module', value: 'auth' },
      { kind: 'doc', value: 'docs/prd.md' },
    ],
    statement: 'Use one context ledger per Workspace.',
    openQuestions: ['Should the ledger include links?'],
    links: ['docs/prd.md'],
  }))
  assert.equal(result.isError, false, result.text)
  assert.match(result.text, /ctx-2026-12-15-001/)

  const ledger = await readFile(ledgerPath, 'utf8')
  assert.match(ledger, /<!-- superagent:context-record ctx-2026-12-15-001 -->/)
  assert.match(ledger, /^## ctx-2026-12-15-001$/mu)
  for (const line of [
    '- **Id**: ctx-2026-12-15-001',
    '- **Date**: 2026-12-15',
    '- **Author**: user',
    '- **Origin**: human-confirmed',
    '- **Status**: confirmed',
    '- **Scope**:',
    '  - repo: repo-a',
    '  - module: auth',
    '  - doc: docs/prd.md',
    '- **Statement**: Use one context ledger per Workspace.',
    '- **Open questions**:',
    '  - Should the ledger include links?',
    '- **Supersedes**: (none)',
    '- **Superseded by**: (none)',
    '- **Links**:',
    '  - docs/prd.md',
  ]) {
    assert.ok(ledger.split('\n').includes(line), `ledger includes ${JSON.stringify(line)}\n${ledger}`)
  }
})

test('authority rules reject inferred confirmations and accept pending inferred records', async () => {
  const { agent, root } = await createBoundWorkspace('context-authority')
  const ledgerPath = join(root, 'docs', 'notes', 'context.md')
  const first = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-001',
    author: 'workspace-init',
    statement: 'A confirmed decision.',
  }))
  assert.equal(first.isError, false, first.text)
  const before = await readFile(ledgerPath, 'utf8')

  const inferredConfirmed = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-002',
    author: 'agent',
    origin: 'agent-inferred',
    status: 'confirmed',
    statement: 'An inferred decision must not become authoritative.',
  }))
  assert.equal(inferredConfirmed.isError, true)
  assert.match(inferredConfirmed.text, /agent-inferred|confirmed/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), before)

  const alreadySuperseded = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-003',
    status: 'superseded',
    statement: 'A new record cannot be born superseded.',
  }))
  assert.equal(alreadySuperseded.isError, true)
  assert.match(alreadySuperseded.text, /superseded/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), before)

  const inferredPending = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-004',
    author: 'agent',
    origin: 'agent-inferred',
    status: 'pending',
    statement: 'An inferred open question.',
    openQuestions: ['Is this the right boundary?'],
  }))
  assert.equal(inferredPending.isError, false, inferredPending.text)
  const ledger = await readFile(ledgerPath, 'utf8')
  assert.match(ledger, /- \*\*Origin\*\*: agent-inferred/)
  assert.match(ledger, /- \*\*Status\*\*: pending/)
})

test('invalid fields, ids, dates, and duplicate ids are rejected with clear reasons', async () => {
  const { agent, root } = await createBoundWorkspace('context-validation')
  const ledgerPath = join(root, 'docs', 'notes', 'context.md')
  const base = record({ id: 'ctx-2026-12-15-001', author: 'user' })
  const first = await callTool(ctx, agent, CONTEXT_TOOL, base)
  assert.equal(first.isError, false, first.text)
  const before = await readFile(ledgerPath, 'utf8')

  const invalidId = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'Has Space',
    statement: 'bad id',
  }))
  assert.equal(invalidId.isError, true)
  assert.match(invalidId.text, /id/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), before)

  const duplicateId = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-001',
    statement: 'duplicate',
  }))
  assert.equal(duplicateId.isError, true)
  assert.match(duplicateId.text, /already exists|duplicate/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), before)

  const invalidDate = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-002',
    date: '2026-02-30',
    statement: 'bad date',
  }))
  assert.equal(invalidDate.isError, true)
  assert.match(invalidDate.text, /date/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), before)

  const emptyStatement = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-003',
    statement: '   ',
  }))
  assert.equal(emptyStatement.isError, true)
  assert.match(emptyStatement.text, /statement/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), before)

  const emptyAuthor = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-004',
    author: '',
    statement: 'no author',
  }))
  assert.equal(emptyAuthor.isError, true)
  assert.match(emptyAuthor.text, /author/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), before)

  const emptyScope = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-005',
    scope: [],
    statement: 'no scope',
  }))
  assert.equal(emptyScope.isError, true)
  assert.match(emptyScope.text, /scope/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), before)

  const missingStatement = await callTool(ctx, agent, CONTEXT_TOOL, {
    id: 'ctx-2026-12-15-006',
    date: '2026-12-15',
    author: 'user',
    origin: 'human-confirmed',
    status: 'confirmed',
    scope: [{ kind: 'repo', value: 'repo-a' }],
  })
  assert.equal(missingStatement.isError, true)
  assert.match(missingStatement.text, /statement/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), before)
})

test('supersedes atomically updates older records while preserving history and unrelated file content', async () => {
  const { agent, root } = await createBoundWorkspace('context-supersede')
  const ledgerPath = join(root, 'docs', 'notes', 'context.md')
  await mkdir(join(root, 'docs', 'notes'), { recursive: true })
  const existing = [
    '# Existing notes',
    '',
    'Keep this prose exactly as written.',
    '',
    '- a normal bullet that is not a context record',
    '',
  ].join('\n')
  await writeFile(ledgerPath, existing, 'utf8')

  const add = (input) => callTool(ctx, agent, CONTEXT_TOOL, record(input))
  const first = await add({
    id: 'ctx-2026-12-15-001',
    statement: 'First decision stays in history.',
    links: ['docs/decision-1.md'],
  })
  assert.equal(first.isError, false, first.text)
  const second = await add({
    id: 'ctx-2026-12-15-002',
    statement: 'Second decision stays in history.',
  })
  assert.equal(second.isError, false, second.text)
  const ledgerBefore = await readFile(ledgerPath, 'utf8')
  assert.ok(ledgerBefore.startsWith(existing), 'existing file content is preserved')

  const replaced = await add({
    id: 'ctx-2026-12-15-003',
    statement: 'Replacement decision.',
    supersedes: ['ctx-2026-12-15-001', 'ctx-2026-12-15-002'],
  })
  assert.equal(replaced.isError, false, replaced.text)
  assert.match(replaced.text, /ctx-2026-12-15-001/)
  assert.match(replaced.text, /ctx-2026-12-15-002/)

  const ledger = await readFile(ledgerPath, 'utf8')
  assert.ok(ledger.startsWith(existing), 'unrelated content is still byte-for-byte intact')
  for (const id of ['ctx-2026-12-15-001', 'ctx-2026-12-15-002']) {
    assert.match(ledger, new RegExp(`^## ${id}$`, 'mu'), `${id} history is retained`)
    assert.match(ledger, new RegExp(`- \\*\\*Superseded by\\*\\*: ctx-2026-12-15-003`, 'u'))
  }
  assert.match(ledger, /- \*\*Statement\*\*: First decision stays in history\./)
  assert.match(ledger, /- \*\*Statement\*\*: Second decision stays in history\./)
  assert.match(ledger, /- \*\*Links\*\*:\n  - docs\/decision-1\.md/)
  assert.match(ledger, /- \*\*Statement\*\*: Replacement decision\./)
  assert.match(ledger, /- \*\*Supersedes\*\*: ctx-2026-12-15-001, ctx-2026-12-15-002/)
  const statuses = [...ledger.matchAll(/^- \*\*Status\*\*: (\S+)$/gmu)].map(match => match[1])
  assert.deepEqual(statuses, ['superseded', 'superseded', 'confirmed'])

  const beforeReject = ledger
  const again = await add({
    id: 'ctx-2026-12-15-004',
    statement: 'Supersede an already superseded record.',
    supersedes: ['ctx-2026-12-15-001'],
  })
  assert.equal(again.isError, true)
  assert.match(again.text, /already superseded/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), beforeReject)

  const unknown = await add({
    id: 'ctx-2026-12-15-005',
    statement: 'Supersede an unknown record.',
    supersedes: ['ctx-2026-12-15-999'],
  })
  assert.equal(unknown.isError, true)
  assert.match(unknown.text, /does not exist|unknown/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), beforeReject)

  const self = await add({
    id: 'ctx-2026-12-15-006',
    statement: 'Supersede itself.',
    supersedes: ['ctx-2026-12-15-006'],
  })
  assert.equal(self.isError, true)
  assert.match(self.text, /itself/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), beforeReject)

  const invalidReference = await add({
    id: 'ctx-2026-12-15-007',
    statement: 'Supersede an invalid id.',
    supersedes: ['Not Valid'],
  })
  assert.equal(invalidReference.isError, true)
  assert.match(invalidReference.text, /supersedes/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), beforeReject)
})

test('only the bound Domain Lead may append; other Sessions and non-Workspace Sessions are rejected', async () => {
  const { agent: main, root, base } = await createBoundWorkspace('context-main-only')
  const ledgerPath = join(root, 'docs', 'notes', 'context.md')
  const other = await newAgent('context-other', root)
  assert.equal(
    ctx.tools.getAll(other).some(entry => entry.name === CONTEXT_TOOL),
    false,
    'an ordinary unbound Session sees no Superagent plugin tools',
  )
  const rejected = await callTool(ctx, other, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-010',
    statement: 'Not the bound Domain Lead.',
  }))
  assert.equal(rejected.isError, true)
  assert.match(rejected.text, /ordinary unbound Session|not available|unavailable/i)
  await assert.rejects(stat(ledgerPath), { code: 'ENOENT' })

  const outsider = await newAgent('context-outsider', base)
  const outside = await callTool(ctx, outsider, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-011',
    statement: 'Not in a Workspace.',
  }))
  assert.equal(outside.isError, true)
  assert.match(outside.text, /ordinary unbound Session|not available|unavailable/i)

  const accepted = await callTool(ctx, main, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-012',
    statement: 'The bound Domain Lead writes.',
  }))
  assert.equal(accepted.isError, false, accepted.text)
  assert.match(await readFile(ledgerPath, 'utf8'), /ctx-2026-12-15-012/)
})

test('an agent-inferred record cannot supersede a confirmed decision, while a human-confirmed one can', async () => {
  const { agent, root } = await createBoundWorkspace('context-supersede-authority')
  const ledgerPath = join(root, 'docs', 'notes', 'context.md')
  const confirmed = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-001',
    statement: 'A confirmed decision that stays authoritative.',
  }))
  assert.equal(confirmed.isError, false, confirmed.text)
  const before = await readFile(ledgerPath, 'utf8')

  const rejected = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-002',
    author: 'agent',
    origin: 'agent-inferred',
    status: 'pending',
    statement: 'An inferred question that must not remove the confirmed decision.',
    supersedes: ['ctx-2026-12-15-001'],
  }))
  assert.equal(rejected.isError, true)
  assert.match(rejected.text, /confirmed.*cannot be superseded|only a human-confirmed record/i)
  assert.equal(await readFile(ledgerPath, 'utf8'), before)
  assert.doesNotMatch(before, /- \*\*Status\*\*: superseded/)

  const replaced = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-003',
    statement: 'A human-confirmed replacement decision.',
    supersedes: ['ctx-2026-12-15-001'],
  }))
  assert.equal(replaced.isError, false, replaced.text)
  const ledger = await readFile(ledgerPath, 'utf8')
  assert.match(ledger, /- \*\*Superseded by\*\*: ctx-2026-12-15-003/)
})

test('Workers do not see the context write tool and cannot append', async () => {
  const { agent: main, root } = await createBoundWorkspace('context-worker')
  const ledgerPath = join(root, 'docs', 'notes', 'context.md')
  const worker = await newAgent('context-worker-agent', root, { origin: 'subagent' })

  assert.ok(
    ctx.tools.getAll(main).some(entry => entry.name === CONTEXT_TOOL),
    'the Domain Lead sees the context tool',
  )
  assert.equal(
    ctx.tools.getAll(worker).some(entry => entry.name === CONTEXT_TOOL),
    false,
    'a Worker tool list never contains the context write tool',
  )
  const rejected = await callTool(ctx, worker, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-020',
    statement: 'A Worker must not write context.',
  }))
  assert.equal(rejected.isError, true)
  await assert.rejects(stat(ledgerPath), { code: 'ENOENT' })
})

test('a Worker Session that existed before the plugin loaded also has the context tool hidden and denied', async () => {
  const otherHost = await openRealHost()
  try {
    const base = await freshDirFor(otherHost.home, 'context-preworker')
    const workspacePath = join(base, 'feat-preworker')
    await createWorkbenchWorkspace(workspacePath, { title: 'Pre Worker' })
    const root = await realpath(workspacePath)
    const agentOptions = { provider: 'deepseek-official', model: 'deepseek-flash' }
    const mainHandle = await otherHost.ctx.agents.create({
      sessionId: 'context-preworker-main',
      meta: { cwd: base },
      agentOptions,
    })
    const workerHandle = await otherHost.ctx.agents.create({
      sessionId: 'context-preworker-worker',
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

      assert.equal(
        otherHost.ctx.tools.getAll(workerHandle.agent).some(entry => entry.name === CONTEXT_TOOL),
        false,
        'a pre-existing Worker tool list never contains the context write tool',
      )
      const rejected = await callTool(otherHost.ctx, workerHandle.agent, CONTEXT_TOOL, record({
        id: 'ctx-2026-12-15-100',
        statement: 'A pre-existing Worker must not write context.',
      }))
      assert.equal(rejected.isError, true)
      assert.match(rejected.text, /unknown tool|Worker|subagent/i)
      await assert.rejects(stat(join(root, 'docs', 'notes', 'context.md')), { code: 'ENOENT' })
    } finally {
      await workerHandle.dispose()
      await mainHandle.dispose()
    }
  } finally {
    await otherHost.close()
  }
})

test('concurrent tool calls are serialized so no appended record is lost', async () => {
  const { agent, root } = await createBoundWorkspace('context-concurrent')
  const ledgerPath = join(root, 'docs', 'notes', 'context.md')
  const ids = Array.from({ length: 8 }, (_, index) => `ctx-2026-12-15-${String(index + 1).padStart(3, '0')}`)
  const results = await Promise.all(ids.map((id, index) => callTool(ctx, agent, CONTEXT_TOOL, record({
    id,
    statement: `Concurrent decision ${index + 1}.`,
  }))))
  for (const result of results) {
    assert.equal(result.isError, false, result.text)
  }
  const ledger = await readFile(ledgerPath, 'utf8')
  for (const [index, id] of ids.entries()) {
    assert.match(ledger, new RegExp(`^## ${id}$`, 'mu'), `${id} is present`)
    assert.match(ledger, new RegExp(`- \\*\\*Statement\\*\\*: Concurrent decision ${index + 1}\\.`, 'u'))
  }
  const markers = [...ledger.matchAll(/^<!-- superagent:context-record /gmu)]
  assert.equal(markers.length, ids.length)
  assert.deepEqual(await readdir(join(root, 'docs', 'notes')), ['context.md'], 'no temporary files remain')
})

test('concurrent supersession attempts serialize; only one new record wins', async () => {
  const { agent, root } = await createBoundWorkspace('context-concurrent-supersede')
  const ledgerPath = join(root, 'docs', 'notes', 'context.md')
  const initial = await callTool(ctx, agent, CONTEXT_TOOL, record({
    id: 'ctx-2026-12-15-000',
    statement: 'Original decision.',
  }))
  assert.equal(initial.isError, false, initial.text)

  const results = await Promise.all([
    callTool(ctx, agent, CONTEXT_TOOL, record({
      id: 'ctx-2026-12-15-001',
      statement: 'Replacement one.',
      supersedes: ['ctx-2026-12-15-000'],
    })),
    callTool(ctx, agent, CONTEXT_TOOL, record({
      id: 'ctx-2026-12-15-002',
      statement: 'Replacement two.',
      supersedes: ['ctx-2026-12-15-000'],
    })),
  ])
  const successes = results.filter(result => !result.isError)
  const failures = results.filter(result => result.isError)
  assert.equal(successes.length, 1, results.map(result => result.text).join('\n'))
  assert.equal(failures.length, 1)
  assert.match(failures[0].text, /already superseded/i)

  const ledger = await readFile(ledgerPath, 'utf8')
  const winner = successes[0].text.match(/ctx-2026-12-15-00[12]/u)?.[0]
  assert.ok(winner, successes[0].text)
  const loser = winner === 'ctx-2026-12-15-001' ? 'ctx-2026-12-15-002' : 'ctx-2026-12-15-001'
  assert.match(ledger, new RegExp(`- \\*\\*Superseded by\\*\\*: ${winner}`, 'u'))
  assert.match(ledger, new RegExp(`^## ${winner}$`, 'mu'))
  assert.doesNotMatch(ledger, new RegExp(`^## ${loser}$`, 'mu'))
  assert.match(ledger, /^## ctx-2026-12-15-000$/mu)
})
