import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  addWorktree,
  callPanel,
  callTool,
  createGitRepo,
  runGit,
  snapshotDirectory,
} from './helpers/workspace-fixture.mjs'

const TOOL = 'superagent_workspace'
const WEBSERVER_PATCH = `- insert:
    - id: webserver
      name: '@deepseek-ai/dsh-host-webserver'
      config:
        host: 127.0.0.1
        port: 0
`

let host
let ctx
let pluginModule
let adapterDispose
const handles = []

before(async () => {
  host = await openRealHost({ extraPatch: WEBSERVER_PATCH })
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  // create binds a fresh Domain Lead whose queued handover prompt runs the
  // profile's fake model.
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
  await waitForRoute()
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

/** Resolve the Domain Lead the Host bound for a create result. */
async function boundLead(result, initiatorId) {
  const planningSessionId = result.result.value.workspace.planningSessionId
  assert.ok(planningSessionId)
  assert.notEqual(planningSessionId, initiatorId)
  const agent = ctx.agents.get(planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  return agent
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

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

function readUrl(query, path = pluginModule.WORKSPACE_PANEL_READ_PATH) {
  const url = new URL(`http://webserver${path}`)
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, value)
  }
  return url.toString()
}

async function readRoute(query, options = {}) {
  const target = options.ctx ?? ctx
  const response = await target.webServer.readResource(
    new Request(readUrl(query, options.path ?? pluginModule.WORKSPACE_PANEL_READ_PATH), {
      method: options.method ?? 'GET',
    }),
    target.connection.browserPeer,
  )
  const text = await response.text()
  let value
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  return { response, status: response.status, text, value }
}

async function waitForRoute(target) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await readRoute(
      { sessionId: 'route-ready-probe', action: 'overview' },
      target === undefined ? {} : { ctx: target },
    )
    if (result.response.headers.get('content-type')?.includes('application/json') === true) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('the Superagent Workbench read route was not registered')
}

test('the optional WebServer route reuses overview and init-status without logging a command', async () => {
  const base = await freshDir('read-route')
  const root = join(base, 'feat-read-route')
  const initiator = await newAgent('route-overview-agent', base)
  const created = await callTool(ctx, initiator, TOOL, {
    action: 'create',
    path: root,
    title: 'Read Route Workspace',
  })
  assert.equal(created.isError, false, created.text)
  const agent = await boundLead(created, 'route-overview-agent')
  const canonical = await realpath(root)
  assert.equal(
    (await agent.session.readEvents()).filter(event => event.type === 'command/run').length,
    0,
    'the setup tool call does not log a panel command',
  )

  const overview = await readRoute({ sessionId: agent.id, action: 'overview' })
  assert.equal(overview.status, 200, overview.text)
  assert.ok(
    overview.value.workspaces.some(row => row.root === canonical),
    'overview returns the global Workspace list',
  )
  assert.equal(overview.value.init.found, true)
  assert.equal(overview.value.init.workspace.root, canonical)

  const status = await readRoute({
    sessionId: agent.id,
    action: 'init-status',
    path: canonical,
  })
  assert.equal(status.status, 200, status.text)
  assert.equal(status.value.found, true)
  assert.equal(status.value.workspace.root, canonical)
  assert.equal(status.value.init.promptShown, false, 'create no longer asks the initialization range in the caller')

  const events = await agent.session.readEvents()
  assert.equal(
    events.filter(event => event.type === 'command/run').length,
    0,
    'read-only route calls produce no command/run records',
  )
  assert.equal(
    events.filter(event => event.type === 'command/done').length,
    0,
    'read-only route calls produce no command/done records',
  )

  const commandOverview = await callPanel(ctx, agent, { action: 'overview' })
  assert.equal(commandOverview.ok, true, commandOverview.text)
  assert.deepEqual(overview.value, commandOverview.value, 'the route uses the same overview operation')
  const commandStatus = await callPanel(ctx, agent, { action: 'init-status', path: canonical })
  assert.equal(commandStatus.ok, true, commandStatus.text)
  assert.deepEqual(status.value, commandStatus.value, 'the route uses the same init-status operation')
  assert.equal(
    (await agent.session.readEvents()).filter(event => event.type === 'command/run').length,
    2,
    'only the explicit comparison commands are logged',
  )
})

function needYouTicket(number, title, execution, worker = 'none') {
  return `# ${number}: ${title}

**What to build:** Exercise the read-only need-you action.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** ${execution}
**Worker:** ${worker}
**Reports:** none
`
}

test('the read route answers need-you for the current Workspace and the command fallback agrees', async () => {
  const base = await freshDir('read-need-you')
  const root = join(base, 'feat-need-you')
  const initiator = await newAgent('route-need-you-agent', base)
  const created = await callTool(ctx, initiator, TOOL, {
    action: 'create',
    path: root,
    title: 'Need You Workspace',
  })
  assert.equal(created.isError, false, created.text)
  const agent = await boundLead(created, 'route-need-you-agent')
  const canonical = await realpath(root)

  const issues = join(root, '.scratch', 'demo', 'issues')
  await mkdir(issues, { recursive: true })
  await writeFile(join(issues, '01-review.md'), needYouTicket('01', 'Review me', 'review'), 'utf8')
  await writeFile(join(issues, '02-blocked.md'), needYouTicket('02', 'Blocked on a human', 'blocked'), 'utf8')
  await writeFile(join(issues, '03-answer.md'), needYouTicket('03', 'Answer me', 'needs-decision'), 'utf8')
  await writeFile(join(issues, '04-failed.md'), needYouTicket('04', 'Failed, handle me', 'failed'), 'utf8')
  await writeFile(join(issues, '05-pending.md'), needYouTicket('05', 'Waiting on dependency', 'pending'), 'utf8')
  await writeFile(join(issues, '06-running.md'), needYouTicket('06', 'Worker is running', 'running', 'worker-1'), 'utf8')
  await writeFile(join(issues, '07-done.md'), needYouTicket('07', 'Already accepted', 'done'), 'utf8')
  const other = join(root, '.scratch', 'other', 'issues')
  await mkdir(other, { recursive: true })
  await writeFile(join(other, '01-review.md'), needYouTicket('01', 'Other feature review', 'review'), 'utf8')

  const before = await snapshotDirectory(root)
  const route = await readRoute({ sessionId: agent.id, action: 'need-you' })
  assert.equal(route.status, 200, route.text)
  assert.equal(route.value.workspace, canonical)
  assert.deepEqual(
    route.value.tasks.map(task => task.id),
    ['demo/02', 'demo/03', 'demo/04'],
    'only blocked, failed, and needs-decision tickets across the Workspace are returned',
  )
  const byId = new Map(route.value.tasks.map(task => [task.id, task]))
  assert.equal(byId.has('demo/01'), false, 'review waits for Host auto-integration, not a person')
  assert.equal(byId.has('other/01'), false)
  assert.equal(byId.get('demo/02').waitsFor, 'blocked')
  assert.equal(byId.get('demo/02').execution, 'blocked')
  assert.equal(byId.get('demo/03').waitsFor, 'answer')
  assert.equal(byId.get('demo/04').waitsFor, 'blocked')
  assert.equal(byId.get('demo/04').execution, 'failed')
  for (const row of route.value.tasks) {
    assert.equal(row.rowKind, 'ticket', `${row.id}: the Host marks a real ticket row as ticket`)
    assert.equal(typeof row.hint, 'string', `${row.id}: the Host sends a guidance hint`)
    assert.notEqual(row.hint.trim(), '', `${row.id}: the hint is readable guidance`)
    assert.equal(
      row.owner,
      row.waitsFor === 'answer' ? 'human' : 'domain-lead',
      `${row.id}: the Host sends the owner derived from the row kind`,
    )
  }
  assert.match(byId.get('demo/02').hint, /resolve|处置/iu, 'the blocked hint explains how to handle the row')
  assert.match(byId.get('demo/03').hint, /answer|回答/iu, 'the needs-decision hint explains the answer path')
  assert.deepEqual(await snapshotDirectory(root), before, 'the need-you read changes nothing')

  const eventsAfterRoute = await agent.session.readEvents()
  assert.equal(
    eventsAfterRoute.filter(event => event.type === 'command/run').length,
    0,
    'the read route logs no command',
  )

  const viaCommand = await callPanel(ctx, agent, { action: 'need-you' })
  assert.equal(viaCommand.ok, true, viaCommand.text)
  assert.deepEqual(viaCommand.value, route.value, 'the command fallback uses the same need-you operation')

  const withPath = await readRoute({ sessionId: agent.id, action: 'need-you', path: canonical })
  assert.equal(withPath.status, 400)
  assert.equal(withPath.value.error.code, 'invalid-request')
  assert.match(withPath.value.error.message, /need-you read accepts no path/)

  const missingAgent = 'route-need-you-missing'
  const notLive = await readRoute({ sessionId: missingAgent, action: 'need-you' })
  assert.equal(notLive.status, 404)
  assert.equal(notLive.value.error.code, 'session-not-live')
  assert.equal(ctx.agents.get(missingAgent), undefined, 'the need-you read never creates an Agent')
})

test('the read route validates requests and resolves only a live Agent without mutating state', async () => {
  const base = await freshDir('read-validation')
  const agent = await newAgent('route-validation-agent', base)

  const missingSession = await readRoute({ action: 'overview' })
  assert.equal(missingSession.status, 400)
  assert.equal(missingSession.value.error.code, 'invalid-request')

  const writePath = join(base, 'feat-never-created')
  const writeAction = await readRoute({ sessionId: agent.id, action: 'create', path: writePath })
  assert.equal(writeAction.status, 400)
  assert.equal(writeAction.value.error.code, 'invalid-request')
  assert.match(writeAction.value.error.message, /Unsupported Workspace read action/)
  assert.equal(await pathExists(writePath), false, 'the route cannot create a Workspace')
  assert.equal(
    ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId).endsWith('feat-never-created')),
    false,
  )

  const claimAction = await readRoute({ sessionId: agent.id, action: 'init-claim' })
  assert.equal(claimAction.status, 400)
  assert.equal(claimAction.value.error.code, 'invalid-request')

  const overviewWithPath = await readRoute({
    sessionId: agent.id,
    action: 'overview',
    path: join(base, 'ignored'),
  })
  assert.equal(overviewWithPath.status, 400)
  assert.match(overviewWithPath.value.error.message, /overview read accepts no path/)

  const unknownField = await readRoute({
    sessionId: agent.id,
    action: 'overview',
    extra: 'ignored',
  })
  assert.equal(unknownField.status, 400)
  assert.match(unknownField.value.error.message, /Unsupported read query field/)

  const post = await readRoute({ sessionId: agent.id, action: 'overview' }, { method: 'POST' })
  assert.equal(post.status, 405, 'the route is read-only GET/HEAD')

  const missingAgent = 'route-missing-agent'
  const notLive = await readRoute({ sessionId: missingAgent, action: 'overview' })
  assert.equal(notLive.status, 404)
  assert.equal(notLive.value.error.code, 'session-not-live')
  assert.match(notLive.value.error.message, /not live/)
  assert.equal(ctx.agents.get(missingAgent), undefined, 'the route never creates an Agent')

  const wrongPath = await readRoute(
    { sessionId: agent.id, action: 'overview' },
    { path: `${pluginModule.WORKSPACE_PANEL_READ_PATH}/create` },
  )
  assert.equal(wrongPath.status, 400)
  assert.equal(wrongPath.value.error.code, 'invalid-request')

  assert.equal(
    (await agent.session.readEvents()).filter(event => event.type === 'command/run').length,
    0,
    'rejected read requests leave no command records',
  )

  const createdPath = join(base, 'feat-command-write')
  const write = await callPanel(ctx, agent, {
    action: 'create',
    path: createdPath,
    title: 'Command Write',
  })
  assert.equal(write.ok, true, write.text)
  const events = await agent.session.readEvents()
  assert.ok(
    events.some(event => event.type === 'command/run'),
    'write actions still run through the session command',
  )
})

test('the read route keeps the WebServer default required admission', async () => {
  const url = readUrl({ sessionId: 'route-auth-probe', action: 'overview' })
  const response = await fetch(`${ctx.webServer.getOrigin()}${new URL(url).pathname}${new URL(url).search}`)
  await response.body?.cancel()
  assert.ok(
    [401, 403, 503].includes(response.status),
    `expected the required-admission route to reject an unauthenticated request, got ${response.status}`,
  )
})

test('a base-only Host without WebServer still loads and keeps the command path', async () => {
  const baseHost = await openRealHost()
  const baseHandles = []
  try {
    const baseContext = baseHost.ctx
    await baseContext.plugin(pluginModule, pluginModule.Config({}))
    assert.equal(baseContext.get('webServer'), undefined, 'the base-only Host has no WebServer')
    const handle = await baseContext.agents.create({
      sessionId: 'route-base-only-agent',
      meta: { cwd: baseHost.home },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    baseHandles.push(handle)
    const listed = await callPanel(baseContext, handle.agent, { action: 'list' })
    assert.equal(listed.ok, true, listed.text)
    assert.deepEqual(listed.value.workspaces, [])
    assert.equal(
      baseContext.commands.find(handle.agent, 'superagent-workspace') !== undefined,
      true,
      'the session command remains available without the optional read route',
    )
  } finally {
    for (const handle of baseHandles.reverse()) await handle.dispose()
    await baseHost.close()
  }
})


function repositoriesTable(rows) {
  return [
    '# Read Repositories',
    '',
    '## 仓库工作树',
    '',
    '<!-- workbench-repo-table: v2 -->',
    '| Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n')
}

test('the repositories action returns the repository table with local Git state and never writes', async () => {
  const base = await freshDir('read-repositories')
  const root = join(base, 'feat-repositories')
  const initiator = await newAgent('route-repositories-agent', base)
  const created = await callTool(ctx, initiator, TOOL, {
    action: 'create',
    path: root,
    title: 'Read Repositories',
  })
  assert.equal(created.isError, false, created.text)
  const agent = await boundLead(created, 'route-repositories-agent')
  const canonical = await realpath(root)

  const sources = join(base, 'repository-sources')
  addWorktree(await createGitRepo(join(sources, 'dev')), join(root, 'api'), 'feat/x')
  addWorktree(await createGitRepo(join(sources, 'contract')), join(root, 'contract'), 'contract-main')
  runGit(['tag', 'v1.3.0'], join(root, 'contract'))
  addWorktree(await createGitRepo(join(sources, 'reference')), join(root, 'upstream'), 'reference-main')
  const contractCommit = runGit(['rev-parse', 'v1.3.0^{commit}'], join(root, 'contract')).trim()

  await writeFile(join(root, 'WORKSPACE.md'), repositoriesTable([
    '| `api` | dev | `.git/api` | `feat/x` | - | `api` |',
    '| `contract` | contract | `.git/contract` | `contract-main` | `v1.3.0` | `contract` |',
    '| `upstream` | reference | `.git/upstream` | `reference-main` | - | `upstream` |',
  ]), 'utf8')

  const clean = await readRoute({ sessionId: agent.id, action: 'repositories' })
  assert.equal(clean.status, 200, clean.text)
  assert.equal(clean.value.workspace, canonical)
  assert.deepEqual(clean.value.repositories, [
    { repo: 'api', type: 'dev', branch: 'feat/x', clean: true },
    {
      repo: 'contract',
      type: 'contract',
      contract: 'v1.3.0',
      commit: contractCommit,
      shortCommit: contractCommit.slice(0, 7),
    },
    { repo: 'upstream', type: 'reference' },
  ])
  assert.deepEqual(
    Object.keys(clean.value.repositories[1]).sort(),
    ['commit', 'contract', 'repo', 'shortCommit', 'type'],
    'a contract row shows only its tag and that tag commit, never a trunk comparison',
  )

  await writeFile(join(root, 'api', 'untracked.txt'), 'dirty\n', 'utf8')
  const dirty = await readRoute({ sessionId: agent.id, action: 'repositories' })
  assert.equal(dirty.status, 200, dirty.text)
  assert.equal(dirty.value.repositories[0].clean, false)
  assert.equal(dirty.value.repositories[0].branch, 'feat/x')

  const eventsAfterReads = await agent.session.readEvents()
  assert.equal(
    eventsAfterReads.filter(event => event.type === 'command/run').length,
    0,
    'the repositories read leaves no command in the Session timeline',
  )
  const before = await snapshotDirectory(join(root, 'api'))
  await readRoute({ sessionId: agent.id, action: 'repositories' })
  assert.deepEqual(await snapshotDirectory(join(root, 'api')), before, 'the read changes no worktree file')

  // No type column: the legacy table still reads every row as dev.
  await writeFile(join(root, 'WORKSPACE.md'), [
    '# Legacy',
    '',
    '## 仓库工作树',
    '',
    '| Worktree | 真实仓库 | 分支 | 目录 |',
    '| --- | --- | --- | --- |',
    '| `api` | `.git/api` | `feat/x` | `api` |',
    '',
  ].join('\n'), 'utf8')
  const legacy = await readRoute({ sessionId: agent.id, action: 'repositories' })
  assert.equal(legacy.status, 200, legacy.text)
  assert.deepEqual(legacy.value.repositories, [
    { repo: 'api', type: 'dev', branch: 'feat/x', clean: false },
  ])

  // A placeholder-only repository table is empty, never an error.
  await writeFile(join(root, 'WORKSPACE.md'), [
    '# Empty',
    '',
    '## 仓库工作树',
    '',
    '| Worktree | 真实仓库 | 分支 | 目录 |',
    '| --- | --- | --- | --- |',
    '| — | — | — | — |',
    '',
  ].join('\n'), 'utf8')
  const empty = await readRoute({ sessionId: agent.id, action: 'repositories' })
  assert.equal(empty.status, 200, empty.text)
  assert.deepEqual(empty.value, { workspace: canonical, repositories: [] })

  await rm(join(root, 'WORKSPACE.md'))
  const missing = await readRoute({ sessionId: agent.id, action: 'repositories' })
  assert.equal(missing.status, 200, missing.text)
  assert.deepEqual(missing.value, { workspace: canonical, repositories: [] })

  // A Session with no bound/known Workspace is the empty result, not an error.
  const unbound = await newAgent('route-repositories-unbound', base)
  const unknown = await readRoute({ sessionId: unbound.id, action: 'repositories' })
  assert.equal(unknown.status, 200, unknown.text)
  assert.deepEqual(unknown.value, { workspace: null, repositories: [] })

  const withPath = await readRoute({ sessionId: agent.id, action: 'repositories', path: canonical })
  assert.equal(withPath.status, 400)
  assert.equal(withPath.value.error.code, 'invalid-request')
  assert.match(withPath.value.error.message, /repositories read accepts no path/)

  const notLive = await readRoute({ sessionId: 'route-repositories-missing', action: 'repositories' })
  assert.equal(notLive.status, 404)
  assert.equal(notLive.value.error.code, 'session-not-live')
})

test('the authority read scopes status and options by Session role without writing command lines', async () => {
  const base = await freshDir('authority-role')
  const controllerId = 'route-authority-controller'
  const stateDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(stateDir, { recursive: true })
  await writeFile(
    join(stateDir, 'portfolio-controller.json'),
    JSON.stringify({
      version: 1,
      controller: {
        sessionId: controllerId,
        name: 'portfolio-controller',
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
        promptedAt: '2026-12-20T00:00:00.000Z',
      },
    }),
    'utf8',
  )

  const controller = await newAgent(controllerId, base)
  const leadInitiator = await newAgent('route-authority-lead', base)
  const other = await newAgent('route-authority-other', base)
  const secondLeadInitiator = await newAgent('route-authority-second-lead', base)

  const leadRoot = join(base, 'lead-workspace')
  const secondRoot = join(base, 'second-workspace')
  const leadCreated = await callTool(ctx, leadInitiator, TOOL, {
    action: 'create',
    path: leadRoot,
    title: 'Authority Role Lead Workspace',
  })
  assert.equal(leadCreated.isError, false, leadCreated.text)
  const firstLead = ctx.agents.get(leadCreated.result.value.workspace.planningSessionId)
  assert.ok(firstLead)
  await waitIdle(firstLead)
  const lead = firstLead
  const secondCreated = await callTool(ctx, secondLeadInitiator, TOOL, {
    action: 'create',
    path: secondRoot,
    title: 'Authority Role Second Workspace',
  })
  assert.equal(secondCreated.isError, false, secondCreated.text)
  const secondBoundLead = ctx.agents.get(secondCreated.result.value.workspace.planningSessionId)
  assert.ok(secondBoundLead)
  await waitIdle(secondBoundLead)
  const secondLead = secondBoundLead
  const leadCanonical = await realpath(leadRoot)
  const secondCanonical = await realpath(secondRoot)
  await mkdir(join(leadCanonical, '.scratch', 'lead-only'), { recursive: true })
  await mkdir(join(secondCanonical, '.scratch', 'second-only'), { recursive: true })

  const commandCount = async agent => (await agent.session.readEvents())
    .filter(event => event.type === 'command/run').length
  const roleAgents = [controller, lead, other, secondLead]
  const before = await Promise.all(roleAgents.map(commandCount))

  const controllerOverview = await readRoute({ sessionId: controllerId, action: 'overview' })
  assert.equal(controllerOverview.status, 200, controllerOverview.text)
  assert.equal(controllerOverview.value.role, 'controller')
  const leadOverview = await readRoute({ sessionId: lead.id, action: 'overview' })
  assert.equal(leadOverview.status, 200, leadOverview.text)
  assert.equal(leadOverview.value.role, 'domain-lead')
  const otherOverview = await readRoute({ sessionId: other.id, action: 'overview' })
  assert.equal(otherOverview.status, 200, otherOverview.text)
  assert.equal(otherOverview.value.role, 'other')

  const controllerRead = await readRoute({ sessionId: controllerId, action: 'authority' })
  assert.equal(controllerRead.status, 200, controllerRead.text)
  assert.equal(controllerRead.value.role, 'controller')
  assert.ok(Array.isArray(controllerRead.value.status.openDecisions), 'the controller gets the authority status')
  assert.equal(typeof controllerRead.value.status.message, 'string')
  assert.ok(Array.isArray(controllerRead.value.options.workspaces), 'the controller gets all scope options')
  assert.ok(
    controllerRead.value.options.workspaces.some(workspace => workspace.root === leadCanonical
      && workspace.features.includes('lead-only')),
    'the controller sees the first Workspace options',
  )
  assert.ok(
    controllerRead.value.options.workspaces.some(workspace => workspace.root === secondCanonical
      && workspace.features.includes('second-only')),
    'the controller sees the second Workspace options',
  )

  const leadRead = await readRoute({ sessionId: lead.id, action: 'authority' })
  assert.equal(leadRead.status, 200, leadRead.text)
  assert.equal(leadRead.value.role, 'domain-lead')
  assert.deepEqual(Object.keys(leadRead.value).sort(), ['role', 'summary', 'workspace'])
  assert.equal(leadRead.value.workspace.root, leadCanonical)
  assert.deepEqual(leadRead.value.workspace.features, ['lead-only'], 'only the own Workspace is listed')
  assert.equal(leadRead.value.status, undefined, 'a Domain Lead never gets the global authority status')
  assert.equal(leadRead.value.options, undefined, 'a Domain Lead never gets the global scope options')
  assert.deepEqual(
    leadRead.value.summary,
    { inScope: false, features: [] },
    'with no authority recorded no feature of this Workspace is in scope',
  )

  const otherRead = await readRoute({ sessionId: other.id, action: 'authority' })
  assert.equal(otherRead.status, 200, otherRead.text)
  assert.deepEqual(otherRead.value, { role: 'other' }, 'an ordinary Session gets the role marker and no authority data')

  const authorityPath = join(stateDir, 'portfolio-run-authority.json')
  const grantedAt = '2026-12-20T03:00:00.000Z'
  const writeAuthority = record => writeFile(authorityPath, JSON.stringify({ version: 1, authority: record }), 'utf8')
  const activeRecord = (id, scope) => ({
    id,
    scope,
    grantedBy: 'human',
    grantedAt,
    updatedAt: grantedAt,
    status: 'active',
  })

  // A selected scope naming both Workspaces is projected onto the requesting
  // Domain Lead's own Workspace only: the other Workspace's feature never
  // appears in its read payload.
  await writeAuthority(activeRecord('authority-read-selected', {
    kind: 'selected',
    items: [
      { workspace: leadCanonical, feature: 'lead-only' },
      { workspace: secondCanonical, feature: 'second-only' },
    ],
  }))
  const leadSelected = await readRoute({ sessionId: lead.id, action: 'authority' })
  assert.equal(leadSelected.status, 200, leadSelected.text)
  assert.equal(leadSelected.value.role, 'domain-lead')
  assert.deepEqual(leadSelected.value.summary, {
    inScope: true,
    features: ['lead-only'],
    scope: 'selected',
    grantedBy: 'human',
    grantedAt,
  })
  assert.equal(
    JSON.stringify(leadSelected.value).includes('second-only'),
    false,
    'the Domain Lead summary never names another Workspace feature',
  )
  assert.equal(leadSelected.value.status, undefined)
  assert.equal(leadSelected.value.options, undefined)

  const secondLeadRead = await readRoute({ sessionId: secondLead.id, action: 'authority' })
  assert.equal(secondLeadRead.status, 200, secondLeadRead.text)
  assert.equal(secondLeadRead.value.role, 'domain-lead')
  assert.deepEqual(secondLeadRead.value.summary, {
    inScope: true,
    features: ['second-only'],
    scope: 'selected',
    grantedBy: 'human',
    grantedAt,
  })
  assert.equal(JSON.stringify(secondLeadRead.value).includes('lead-only'), false)

  // An `all` scope covers this Workspace's features only, from its own
  // options; it still never leaks the other Workspace's feature.
  await writeAuthority(activeRecord('authority-read-all', { kind: 'all' }))
  const leadAll = await readRoute({ sessionId: lead.id, action: 'authority' })
  assert.equal(leadAll.status, 200, leadAll.text)
  assert.deepEqual(leadAll.value.summary, {
    inScope: true,
    features: ['lead-only'],
    scope: 'all',
    grantedBy: 'human',
    grantedAt,
  })
  assert.equal(JSON.stringify(leadAll.value).includes('second-only'), false)

  // A selected scope that only names another Workspace covers no feature of
  // this Workspace: the summary is the empty, not-in-scope shape.
  await writeAuthority(activeRecord('authority-read-other-workspace', {
    kind: 'selected',
    items: [{ workspace: secondCanonical, feature: 'second-only' }],
  }))
  const leadNotCovered = await readRoute({ sessionId: lead.id, action: 'authority' })
  assert.equal(leadNotCovered.status, 200, leadNotCovered.text)
  assert.deepEqual(leadNotCovered.value.summary, { inScope: false, features: [] })

  // A revoked record only blocks new starts: it covers no feature.
  await writeAuthority({
    ...activeRecord('authority-read-revoked', {
      kind: 'selected',
      items: [{ workspace: leadCanonical, feature: 'lead-only' }],
    }),
    status: 'revoked',
    revokedAt: '2026-12-20T04:00:00.000Z',
    revokedBy: 'human',
  })
  const leadRevoked = await readRoute({ sessionId: lead.id, action: 'authority' })
  assert.equal(leadRevoked.status, 200, leadRevoked.text)
  assert.deepEqual(leadRevoked.value.summary, { inScope: false, features: [] })

  const authorityWithPath = await readRoute({
    sessionId: lead.id,
    action: 'authority',
    path: leadCanonical,
  })
  assert.equal(authorityWithPath.status, 400)
  assert.match(authorityWithPath.value.error.message, /authority read accepts no path/)

  // The ordinary read path still never opens the authority record: an invalid
  // authority file leaves its role marker intact. The Domain Lead summary is
  // the one extra place that reads the durable record, so the same corrupt
  // file surfaces there as a readable error rather than a false "not in scope".
  await writeFile(authorityPath, '{ not json', 'utf8')
  const otherAfter = await readRoute({ sessionId: other.id, action: 'authority' })
  assert.equal(otherAfter.status, 200, otherAfter.text)
  assert.deepEqual(otherAfter.value, { role: 'other' })
  const leadAfter = await readRoute({ sessionId: lead.id, action: 'authority' })
  assert.equal(leadAfter.status, 500)
  assert.equal(leadAfter.value.error.code, 'internal-error')
  assert.match(leadAfter.value.error.message, /not valid JSON/)

  const after = await Promise.all(roleAgents.map(commandCount))
  assert.deepEqual(after, before, 'role-scoped reads write no command lines into any Session')
})

test('an ambiguous legacy double binding grants no Domain Lead role and guesses no Workspace', async () => {
  const base = await freshDir('ambiguous-binding')
  const initiatorA = await newAgent('route-ambiguous-a', base)
  const initiatorB = await newAgent('route-ambiguous-b', base)
  const pathA = join(base, 'ambiguous-a')
  const pathB = join(base, 'ambiguous-b')
  const createdA = await callTool(ctx, initiatorA, TOOL, { action: 'create', path: pathA, title: 'Ambiguous A' })
  assert.equal(createdA.isError, false, createdA.text)
  const canonicalA = await realpath(pathA)
  const createdB = await callTool(ctx, initiatorB, TOOL, { action: 'create', path: pathB, title: 'Ambiguous B' })
  assert.equal(createdB.isError, false, createdB.text)
  const canonicalB = await realpath(pathB)
  const leadId = createdA.result.value.workspace.planningSessionId
  const otherLeadId = createdB.result.value.workspace.planningSessionId
  assert.ok(leadId)
  assert.ok(otherLeadId)
  assert.notEqual(leadId, otherLeadId)
  const lead = ctx.agents.get(leadId)
  assert.ok(lead)
  await waitIdle(lead)

  // With the 1:1 invariant intact, the Domain Lead resolves to its own Workspace.
  const uniqueOverview = await readRoute({ sessionId: leadId, action: 'overview' })
  assert.equal(uniqueOverview.status, 200, uniqueOverview.text)
  assert.equal(uniqueOverview.value.role, 'domain-lead')
  assert.deepEqual(uniqueOverview.value.workspaces.map(row => row.root), [canonicalA])

  // Simulate an old Workspace file that still names one Session twice. The
  // readers must refuse to pick the first match instead of showing a guess.
  const stateFile = join(host.home, 'data', 'dsh-superagent-workbench', 'workspaces.json')
  const before = await readFile(stateFile, 'utf8')
  try {
    const state = JSON.parse(before)
    state.workspaces[canonicalB].planningSessionId = leadId
    await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')

    const ambiguousOverview = await readRoute({ sessionId: leadId, action: 'overview' })
    assert.equal(ambiguousOverview.status, 200, ambiguousOverview.text)
    assert.equal(ambiguousOverview.value.role, 'other', 'no role is granted without a unique binding')
    assert.deepEqual(ambiguousOverview.value.workspaces, [], 'no Workspace is guessed from the first match')

    const ambiguousAuthority = await readRoute({ sessionId: leadId, action: 'authority' })
    assert.equal(ambiguousAuthority.status, 200, ambiguousAuthority.text)
    assert.deepEqual(ambiguousAuthority.value, { role: 'other' })

    // The Portfolio Controller's own read resolves the same unique binding,
    // so its Domain Lead path refuses instead of guessing a root.
    const ambiguousRun = await callPanel(ctx, lead, { action: 'run-requirement', feature: 'ambiguous' })
    assert.equal(ambiguousRun.ok, false)
    assert.match(ambiguousRun.text, /not-main-session|Only the Domain Lead/i)
  } finally {
    await writeFile(stateFile, before, 'utf8')
  }

  const restoredOverview = await readRoute({ sessionId: leadId, action: 'overview' })
  assert.equal(restoredOverview.status, 200, restoredOverview.text)
  assert.equal(restoredOverview.value.role, 'domain-lead')
  assert.deepEqual(restoredOverview.value.workspaces.map(row => row.root), [canonicalA])
})

test('the overview read scopes the five Session-role workbench views without leaking or writing', async () => {
  const base = await freshDir('role-views')
  const stateDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(stateDir, { recursive: true })

  const controllerId = 'route-role-controller'
  const orchestratorId = 'route-role-orchestrator'
  const workerId = 'route-role-worker'
  await writeFile(
    join(stateDir, 'portfolio-controller.json'),
    JSON.stringify({
      version: 1,
      controller: {
        sessionId: controllerId,
        name: 'portfolio-controller',
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
        promptedAt: '2026-12-20T00:00:00.000Z',
      },
    }),
    'utf8',
  )

  const controller = await newAgent(controllerId, base)
  const leadInitiator = await newAgent('route-role-lead', base)
  const secondLeadInitiator = await newAgent('route-role-second-lead', base)
  const other = await newAgent('route-role-other', base)
  const orchestrator = await newAgent(orchestratorId, base)
  const worker = await newAgent(workerId, base)

  const leadRoot = join(base, 'role-lead-workspace')
  const secondRoot = join(base, 'role-second-workspace')
  const leadCreated = await callTool(ctx, leadInitiator, TOOL, {
    action: 'create',
    path: leadRoot,
    title: 'Role Lead Workspace',
  })
  assert.equal(leadCreated.isError, false, leadCreated.text)
  const firstLead = ctx.agents.get(leadCreated.result.value.workspace.planningSessionId)
  assert.ok(firstLead)
  await waitIdle(firstLead)
  const lead = firstLead
  const secondCreated = await callTool(ctx, secondLeadInitiator, TOOL, {
    action: 'create',
    path: secondRoot,
    title: 'Role Second Workspace',
  })
  assert.equal(secondCreated.isError, false, secondCreated.text)
  const secondBoundLead = ctx.agents.get(secondCreated.result.value.workspace.planningSessionId)
  assert.ok(secondBoundLead)
  await waitIdle(secondBoundLead)
  const secondLead = secondBoundLead
  const leadCanonical = await realpath(leadRoot)
  const secondCanonical = await realpath(secondRoot)

  const alphaIssues = join(leadCanonical, '.scratch', 'alpha', 'issues')
  await mkdir(alphaIssues, { recursive: true })
  await writeFile(join(alphaIssues, '01-done.md'), needYouTicket('01', 'Done ticket', 'done', workerId), 'utf8')
  await writeFile(join(alphaIssues, '02-needs.md'), needYouTicket('02', 'Decision ticket', 'needs-decision', lead.id), 'utf8')
  const gammaIssues = join(secondCanonical, '.scratch', 'gamma', 'issues')
  await mkdir(gammaIssues, { recursive: true })
  await writeFile(join(gammaIssues, '01-blocked.md'), needYouTicket('01', 'Other Workspace blocked', 'blocked'), 'utf8')

  const issuedAt = '2026-12-20T00:00:00.000Z'
  const expiresAt = '2099-01-01T00:00:00.000Z'
  const grant = (id, workspace, feature, orchestratorSessionId) => ({
    id,
    workspace,
    feature,
    authorizedBy: lead.id,
    orchestrator: orchestratorSessionId,
    issuedAt,
    expiresAt,
    status: 'started',
    startedAt: issuedAt,
    startedBy: orchestratorSessionId,
  })
  await writeFile(
    join(stateDir, 'run-grants.json'),
    JSON.stringify({
      version: 1,
      grants: {
        'grant-alpha': grant('grant-alpha', leadCanonical, 'alpha', orchestratorId),
        // The controller and the Domain Lead are also named as orchestrators:
        // their higher-precedence durable records must still win.
        'grant-controller': grant('grant-controller', leadCanonical, 'beta', controllerId),
        'grant-domain-lead': grant('grant-domain-lead', leadCanonical, 'beta', lead.id),
      },
    }),
    'utf8',
  )
  await writeFile(
    join(stateDir, 'runs.json'),
    JSON.stringify({
      version: 1,
      sessions: {},
      leases: {},
      runs: {
        [`${leadCanonical}\u0000alpha`]: {
          workspace: leadCanonical,
          feature: 'alpha',
          planningSessionId: lead.id,
          owner: orchestratorId,
          grantId: 'grant-alpha',
          status: 'running',
          startedAt: issuedAt,
          updatedAt: issuedAt,
          maxConcurrent: 1,
          tasks: {
            'alpha/01': { taskId: 'alpha/01', attempts: 1, lastWorker: workerId, execution: 'done' },
            // The Domain Lead is also a lastWorker here: domain-lead still wins.
            'alpha/02': { taskId: 'alpha/02', attempts: 1, lastWorker: lead.id, execution: 'needs-decision' },
          },
        },
      },
    }),
    'utf8',
  )

  const commandCount = async agent => (await agent.session.readEvents())
    .filter(event => event.type === 'command/run').length
  const roleAgents = [controller, lead, secondLead, other, orchestrator, worker]
  const before = await Promise.all(roleAgents.map(commandCount))

  // Five roles, each decided by its durable record. The controller record
  // wins over the grant naming the same Session; the Workspace record wins
  // over the grant / lastWorker naming the Domain Lead.
  const controllerOverview = await readRoute({ sessionId: controllerId, action: 'overview' })
  assert.equal(controllerOverview.status, 200, controllerOverview.text)
  assert.equal(controllerOverview.value.role, 'controller')
  assert.equal(controllerOverview.value.view, undefined, 'the controller has no run/ticket view')
  assert.ok(
    controllerOverview.value.workspaces.some(row => row.root === leadCanonical)
      && controllerOverview.value.workspaces.some(row => row.root === secondCanonical),
    'the controller keeps the cross-Workspace card list',
  )

  const leadOverview = await readRoute({ sessionId: lead.id, action: 'overview' })
  assert.equal(leadOverview.status, 200, leadOverview.text)
  assert.equal(leadOverview.value.role, 'domain-lead')
  assert.equal(leadOverview.value.view, undefined)
  assert.deepEqual(
    leadOverview.value.workspaces.map(row => row.root),
    [leadCanonical],
    'a Domain Lead gets only its own Workspace row, never the other Workspace',
  )
  assert.equal(JSON.stringify(leadOverview.value).includes(secondCanonical), false)
  assert.equal(JSON.stringify(leadOverview.value).includes('Other Workspace blocked'), false)

  const orchestratorOverview = await readRoute({ sessionId: orchestratorId, action: 'overview' })
  assert.equal(orchestratorOverview.status, 200, orchestratorOverview.text)
  assert.equal(orchestratorOverview.value.role, 'orchestrator')
  assert.deepEqual(orchestratorOverview.value.workspaces, [])
  assert.equal(orchestratorOverview.value.view.kind, 'orchestrator')
  assert.equal(orchestratorOverview.value.view.feature, 'alpha')
  assert.equal(orchestratorOverview.value.view.runStatus, 'running')
  assert.equal(orchestratorOverview.value.view.progress.total, 2)
  assert.equal(orchestratorOverview.value.view.progress.done, 1)
  assert.deepEqual(
    orchestratorOverview.value.view.tickets.map(ticket => ticket.id),
    ['alpha/01', 'alpha/02'],
    'the orchestrator sees the ticket progress of its own run feature only',
  )
  assert.equal(JSON.stringify(orchestratorOverview.value).includes('gamma'), false)
  assert.equal(JSON.stringify(orchestratorOverview.value).includes(secondCanonical), false)
  assert.equal(orchestratorOverview.value.authority, undefined)
  assert.equal(orchestratorOverview.value.status, undefined)

  const workerOverview = await readRoute({ sessionId: workerId, action: 'overview' })
  assert.equal(workerOverview.status, 200, workerOverview.text)
  assert.equal(workerOverview.value.role, 'worker')
  assert.deepEqual(workerOverview.value.workspaces, [])
  assert.equal(workerOverview.value.view.kind, 'worker')
  assert.equal(workerOverview.value.view.ticket.id, 'alpha/01')
  assert.equal(workerOverview.value.view.ticket.execution, 'done')
  assert.equal(JSON.stringify(workerOverview.value).includes('alpha/02'), false, 'a Worker sees only its own ticket')
  assert.equal(JSON.stringify(workerOverview.value).includes('gamma'), false)
  assert.equal(workerOverview.value.authority, undefined)

  const otherOverview = await readRoute({ sessionId: other.id, action: 'overview' })
  assert.equal(otherOverview.status, 200, otherOverview.text)
  assert.deepEqual(otherOverview.value, {
    role: 'other',
    workspaces: [],
    init: { found: false },
  }, 'an ordinary Session gets the role marker alone: no Workspace, no run view and no authority')

  // Need-you is role-scoped as well: the controller sees the cross-Workspace
  // aggregate (each row carries its own Workspace root), a Domain Lead only
  // its own Workspace, and every other role reads no ticket.
  const controllerNeedYou = await readRoute({ sessionId: controllerId, action: 'need-you' })
  assert.equal(controllerNeedYou.status, 200, controllerNeedYou.text)
  const controllerRows = controllerNeedYou.value.tasks
  const controllerPairs = controllerRows.map(row => `${row.workspace}|${row.id}`)
  assert.ok(
    controllerPairs.includes(`${leadCanonical}|alpha/02`),
    'the controller need-you aggregate includes the first Workspace row with its Workspace root',
  )
  assert.ok(
    controllerPairs.includes(`${secondCanonical}|gamma/01`),
    'the controller need-you aggregate includes the second Workspace row with its Workspace root',
  )
  assert.equal(
    controllerRows.every(row => typeof row.workspace === 'string' && row.workspace !== ''),
    true,
    'every controller need-you row names its own Workspace root',
  )
  assert.equal(
    controllerRows.every(row => row.rowKind === 'ticket' || row.rowKind === 'derived'),
    true,
    'the controller aggregate carries a structural rowKind on every row',
  )
  assert.equal(
    controllerRows.every(row => typeof row.hint === 'string' && row.hint.trim() !== ''),
    true,
    'the controller aggregate carries a readable hint on every row',
  )
  assert.equal(
    controllerRows.every(row => row.owner === 'human' || row.owner === 'domain-lead'),
    true,
    'the controller aggregate passes the Host-derived owner through on every row',
  )
  const leadNeedYou = await readRoute({ sessionId: lead.id, action: 'need-you' })
  assert.equal(leadNeedYou.status, 200, leadNeedYou.text)
  assert.deepEqual(leadNeedYou.value.tasks.map(row => row.id), ['alpha/02'])
  assert.equal(JSON.stringify(leadNeedYou.value).includes('gamma'), false)
  const otherNeedYou = await readRoute({ sessionId: other.id, action: 'need-you' })
  assert.equal(otherNeedYou.status, 200, otherNeedYou.text)
  assert.deepEqual(otherNeedYou.value, { workspace: '', tasks: [] })
  const workerNeedYou = await readRoute({ sessionId: workerId, action: 'need-you' })
  assert.equal(workerNeedYou.status, 200, workerNeedYou.text)
  assert.deepEqual(workerNeedYou.value, { workspace: '', tasks: [] })

  // The orchestrator / Worker authority read still returns no authority data.
  for (const sessionId of [orchestratorId, workerId, other.id]) {
    const authorityRead = await readRoute({ sessionId, action: 'authority' })
    assert.equal(authorityRead.status, 200, authorityRead.text)
    assert.deepEqual(authorityRead.value, { role: 'other' })
  }

  const after = await Promise.all(roleAgents.map(commandCount))
  assert.deepEqual(after, before, 'role-scoped overview and need-you reads write no command lines into any Session')
})

test('the read route and command fallback return a Domain Lead its open major repair requests as human approval rows', async () => {
  const base = await freshDir('read-repair-approval')
  const root = join(base, 'feat-repair-approval')
  const initiator = await newAgent('route-repair-approval-agent', base)
  const created = await callTool(ctx, initiator, TOOL, {
    action: 'create',
    path: root,
    title: 'Repair Approval Workspace',
  })
  assert.equal(created.isError, false, created.text)
  const lead = await boundLead(created, 'route-repair-approval-agent')
  const canonical = await realpath(root)

  // The active feature exists on disk: the panel only surfaces repair
  // requests whose feature is still live and unarchived.
  await mkdir(join(root, '.scratch', 'demo', 'issues'), { recursive: true })
  const ledgerDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(ledgerDir, { recursive: true })
  const request = (id, risk, task, phenomenon) => ({
    id,
    workspace: canonical,
    feature: 'demo',
    task,
    kind: 'authorization',
    risk,
    status: 'open',
    phenomenon,
    evidence: '.scratch/demo/issues/01.md',
    suggestion: 'Ask a person.',
    createdAt: '2026-12-22T08:00:00.000Z',
    requestedBy: 'controller-session',
  })
  await writeFile(join(ledgerDir, 'repair-requests.json'), `${JSON.stringify({
    version: 1,
    requests: {
      'read-repair-major': request(
        'read-repair-major',
        'major',
        'demo/01',
        'The change moves an authorization boundary.',
      ),
      'read-repair-routine': request(
        'read-repair-routine',
        'routine',
        'demo/02',
        'A routine docs improvement.',
      ),
    },
  }, null, 2)}\n`, 'utf8')

  const route = await readRoute({ sessionId: lead.id, action: 'need-you' })
  assert.equal(route.status, 200, route.text)
  const repairRows = route.value.tasks.filter(row => row.source === 'repair-request')
  assert.deepEqual(
    repairRows.map(row => row.id),
    ['read-repair-major'],
    'the Domain Lead need-you read includes its open major repair requests and no routine request',
  )
  const row = repairRows[0]
  assert.equal(row.feature, 'demo')
  assert.equal(row.title, 'The change moves an authorization boundary.')
  assert.equal(row.execution, 'needs-approval')
  assert.equal(row.waitsFor, 'blocked')
  assert.equal(row.rowKind, 'derived')
  assert.equal(row.owner, 'human')
  assert.equal(row.risk, 'major')
  assert.equal(row.repairKind, 'authorization')
  assert.equal(row.approvalRequired, true)
  assert.equal(typeof row.hint, 'string')
  assert.notEqual(row.hint.trim(), '')

  const viaCommand = await callPanel(ctx, lead, { action: 'need-you' })
  assert.equal(viaCommand.ok, true, viaCommand.text)
  assert.deepEqual(viaCommand.value, route.value, 'the command fallback returns the same approval rows')
})

test('the panel need-you read hides archived and deleted feature repair requests while active todos remain', async () => {
  const base = await freshDir('read-repair-active-scope')
  const root = join(base, 'feat-repair-active-scope')
  const initiator = await newAgent('route-repair-scope-agent', base)
  const created = await callTool(ctx, initiator, TOOL, {
    action: 'create',
    path: root,
    title: 'Repair Scope Workspace',
  })
  assert.equal(created.isError, false, created.text)
  const lead = await boundLead(created, 'route-repair-scope-agent')
  const canonical = await realpath(root)
  const scratch = join(canonical, '.scratch')

  // Active feature: a person-stage ticket and a major repair request both show.
  const activeIssues = join(scratch, 'active', 'issues')
  await mkdir(activeIssues, { recursive: true })
  await writeFile(join(activeIssues, '01-blocked.md'), needYouTicket('01', 'Active blocked ticket', 'blocked'), 'utf8')

  const marker = feature => JSON.stringify({
    archivedAt: '2026-12-22T08:00:00.000Z',
    archivedBy: 'controller-session',
    feature,
    workspace: canonical,
  })

  // Modern archive: marker plus cold-stored spec / tickets, no live content.
  const modernCold = join(scratch, 'archive', 'archived-modern')
  await mkdir(join(modernCold, 'issues'), { recursive: true })
  await writeFile(join(modernCold, 'spec.md'), '# Archived modern\n', 'utf8')
  await writeFile(join(modernCold, 'issues', '01-open.md'), needYouTicket('01', 'Archived modern blocked', 'blocked'), 'utf8')
  await mkdir(join(scratch, 'archived-modern'), { recursive: true })
  await writeFile(join(scratch, 'archived-modern', '.archive.json'), marker('archived-modern'), 'utf8')

  // Legacy marker-only archive: the marker sits beside still-live tickets.
  const legacyIssues = join(scratch, 'archived-legacy', 'issues')
  await mkdir(legacyIssues, { recursive: true })
  await writeFile(join(legacyIssues, '01-open.md'), needYouTicket('01', 'Archived legacy blocked', 'blocked'), 'utf8')
  await writeFile(join(scratch, 'archived-legacy', '.archive.json'), marker('archived-legacy'), 'utf8')

  // 'deleted-feature' has no directory under .scratch at all.
  const ledgerDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(ledgerDir, { recursive: true })
  const request = (id, workspace, feature, risk) => ({
    id,
    workspace,
    feature,
    task: `${feature}/01`,
    kind: 'authorization',
    risk,
    status: 'open',
    phenomenon: `Pending ${risk} repair request for ${feature}.`,
    evidence: `.scratch/${feature}/issues/01-open.md`,
    suggestion: 'Ask a person.',
    createdAt: '2026-12-22T08:00:00.000Z',
    requestedBy: 'controller-session',
  })
  const ledgerPath = join(ledgerDir, 'repair-requests.json')
  await writeFile(ledgerPath, `${JSON.stringify({
    version: 1,
    requests: {
      'repair-active-major': request('repair-active-major', canonical, 'active', 'major'),
      'repair-active-routine': request('repair-active-routine', canonical, 'active', 'routine'),
      'repair-archived-modern': request('repair-archived-modern', canonical, 'archived-modern', 'major'),
      'repair-archived-legacy': request('repair-archived-legacy', canonical, 'archived-legacy', 'major'),
      'repair-deleted-feature': request('repair-deleted-feature', canonical, 'deleted-feature', 'major'),
    },
  }, null, 2)}\n`, 'utf8')
  const ledgerBefore = await readFile(ledgerPath, 'utf8')

  const route = await readRoute({ sessionId: lead.id, action: 'need-you' })
  assert.equal(route.status, 200, route.text)
  const ids = route.value.tasks.map(row => row.id)
  assert.ok(ids.includes('repair-active-major'), 'the active feature major request stays a human todo')
  assert.equal(ids.includes('repair-active-routine'), false, 'a routine request is still not a need-you row')
  assert.equal(ids.includes('repair-archived-modern'), false, 'a modern archive request is hidden')
  assert.equal(ids.includes('repair-archived-legacy'), false, 'a legacy marker-only archive request is hidden')
  assert.equal(ids.includes('repair-deleted-feature'), false, 'a deleted feature request is hidden')
  assert.ok(ids.includes('active/01'), 'active feature ticket todos still show')
  assert.equal(ids.includes('archived-modern/01'), false)
  assert.equal(ids.includes('archived-legacy/01'), false)
  assert.equal(route.value.workspace, canonical)
  const activeRepair = route.value.tasks.find(row => row.id === 'repair-active-major')
  assert.equal(activeRepair.source, 'repair-request')
  assert.equal(activeRepair.feature, 'active')
  assert.equal(activeRepair.execution, 'needs-approval')
  assert.equal(activeRepair.approvalRequired, true)

  const viaCommand = await callPanel(ctx, lead, { action: 'need-you' })
  assert.equal(viaCommand.ok, true, viaCommand.text)
  assert.deepEqual(viaCommand.value, route.value, 'the command fallback returns the same filtered rows')
  assert.equal(await readFile(ledgerPath, 'utf8'), ledgerBefore, 'filtering the read view never rewrites the ledger')

  // The Portfolio Controller aggregate goes through the same panel read and
  // must drop the same historical approval rows across Workspaces.
  const controllerId = 'route-repair-scope-controller'
  await writeFile(join(ledgerDir, 'portfolio-controller.json'), JSON.stringify({
    version: 1,
    controller: {
      sessionId: controllerId,
      name: 'portfolio-controller',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
      promptedAt: '2026-12-20T00:00:00.000Z',
    },
  }), 'utf8')
  const controller = await newAgent(controllerId, base)
  assert.equal(controller.id, controllerId)
  const controllerRoute = await readRoute({ sessionId: controllerId, action: 'need-you' })
  assert.equal(controllerRoute.status, 200, controllerRoute.text)
  const ownRows = controllerRoute.value.tasks.filter(row => row.workspace === canonical)
  const repairIds = ownRows.filter(row => row.source === 'repair-request').map(row => row.id)
  assert.deepEqual(repairIds, ['repair-active-major'],
    'the controller aggregate shows the active major request and hides archived or deleted requests')
  assert.ok(ownRows.some(row => row.id === 'active/01'), 'the controller still sees the active ticket todo')
  assert.equal(ownRows.some(row => row.id === 'archived-modern/01' || row.id === 'archived-legacy/01'), false)
  assert.equal(await readFile(ledgerPath, 'utf8'), ledgerBefore, 'the controller read never rewrites the ledger')
})

test('the read route serves notify-status and notify-quiet-hours with the command JSON and authorization', async () => {
  const base = await freshDir('notify-read-route')
  const stateDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(stateDir, { recursive: true })
  const controllerId = 'route-notify-controller'
  await writeFile(join(stateDir, 'portfolio-controller.json'), JSON.stringify({
    version: 1,
    controller: { sessionId: controllerId, name: 'portfolio-controller' },
  }), 'utf8')

  const controller = await newAgent(controllerId, base)
  const initiatorA = await newAgent('route-notify-lead-a', base)
  const initiatorB = await newAgent('route-notify-lead-b', base)
  const other = await newAgent('route-notify-other', base)
  const createdA = await callTool(ctx, initiatorA, TOOL, {
    action: 'create',
    path: join(base, 'notify-a'),
    title: 'Notify A',
  })
  assert.equal(createdA.isError, false, createdA.text)
  const createdB = await callTool(ctx, initiatorB, TOOL, {
    action: 'create',
    path: join(base, 'notify-b'),
    title: 'Notify B',
  })
  assert.equal(createdB.isError, false, createdB.text)
  const leadA = await boundLead(createdA, 'route-notify-lead-a')
  const leadB = await boundLead(createdB, 'route-notify-lead-b')
  const rootA = await realpath(join(base, 'notify-a'))
  const rootB = await realpath(join(base, 'notify-b'))
  await mkdir(join(rootA, '.scratch', 'alpha'), { recursive: true })
  await mkdir(join(rootB, '.scratch', 'beta'), { recursive: true })

  const commandCount = async agent => (await agent.session.readEvents())
    .filter(event => event.type === 'command/run').length
  const roleAgents = [controller, leadA, leadB, other]
  const before = await Promise.all(roleAgents.map(commandCount))

  // Controller: every registered Workspace, through the read route.
  const controllerStatus = await readRoute({
    sessionId: controllerId,
    action: 'notify-status',
    workspace: rootA,
    feature: 'alpha',
  })
  assert.equal(controllerStatus.status, 200, controllerStatus.text)
  assert.equal(controllerStatus.value.action, 'status')
  assert.equal(controllerStatus.value.workspace, rootA)
  assert.equal(controllerStatus.value.feature, 'alpha')
  assert.equal(controllerStatus.value.bound, false, 'no controller Feishu binding exists in this Host home (the dedicated bot profile is not configured)')
  assert.equal(typeof controllerStatus.value.unboundReason?.message, 'string')
  assert.deepEqual(controllerStatus.value.subscriptions, [])
  assert.equal(controllerStatus.value.workspaceSwitch, false, 'the read returns the default-off workspace switch')
  assert.deepEqual(controllerStatus.value.featureSwitches, [
    { feature: 'alpha', enabled: true, effective: false },
  ], 'the read returns each default-on feature switch and its AND-gated effective value')

  // Domain Lead: its own Workspace only; another Workspace and other roles are refused.
  const leadOwn = await readRoute({
    sessionId: leadA.id,
    action: 'notify-status',
    workspace: rootA,
    feature: 'alpha',
  })
  assert.equal(leadOwn.status, 200, leadOwn.text)
  assert.deepEqual(leadOwn.value, controllerStatus.value, 'the read route returns the command notify-status JSON')
  const leadBOwn = await readRoute({ sessionId: leadB.id, action: 'notify-status', workspace: rootB })
  assert.equal(leadBOwn.status, 200, leadBOwn.text)
  assert.equal(leadBOwn.value.workspace, rootB)
  const leadOther = await readRoute({ sessionId: leadA.id, action: 'notify-status', workspace: rootB })
  assert.equal(leadOther.status, 403, leadOther.text)
  assert.equal(leadOther.value.error.code, 'not-main-session')
  const otherStatus = await readRoute({ sessionId: other.id, action: 'notify-status', workspace: rootA })
  assert.equal(otherStatus.status, 403, otherStatus.text)
  assert.equal(otherStatus.value.error.code, 'not-main-session')

  // Quiet hours: only the durable controller may read the global setting.
  const quiet = await readRoute({ sessionId: controllerId, action: 'notify-quiet-hours' })
  assert.equal(quiet.status, 200, quiet.text)
  assert.equal(quiet.value.action, 'quiet-hours')
  assert.deepEqual(quiet.value.settings, { enabled: true, start: '22:00', end: '08:00' })
  assert.equal(quiet.value.digestAt, '08:00')
  assert.equal(quiet.value.stored, false)
  for (const agent of [leadA, other]) {
    const refused = await readRoute({ sessionId: agent.id, action: 'notify-quiet-hours' })
    assert.equal(refused.status, 403, refused.text)
    assert.equal(refused.value.error.code, 'not-main-session')
  }

  // The query grammar mirrors the command: notify-status needs a Workspace,
  // notify-quiet-hours takes no fields and neither read accepts a path.
  const missingWorkspace = await readRoute({ sessionId: controllerId, action: 'notify-status' })
  assert.equal(missingWorkspace.status, 400)
  assert.match(missingWorkspace.value.error.message, /workspace is required for notify-status/)
  const quietWithFields = await readRoute({
    sessionId: controllerId,
    action: 'notify-quiet-hours',
    workspace: rootA,
  })
  assert.equal(quietWithFields.status, 400)
  assert.match(quietWithFields.value.error.message, /notify-quiet-hours accepts no request fields/)
  const statusWithPath = await readRoute({
    sessionId: controllerId,
    action: 'notify-status',
    workspace: rootA,
    path: rootA,
  })
  assert.equal(statusWithPath.status, 400)
  assert.match(statusWithPath.value.error.message, /notify-status read accepts no path/)
  const missingFeature = await readRoute({
    sessionId: controllerId,
    action: 'notify-status',
    workspace: rootA,
    feature: 'missing',
  })
  assert.equal(missingFeature.status, 400, missingFeature.text)
  assert.equal(missingFeature.value.error.code, 'notify-feature-not-found')

  const afterReads = await Promise.all(roleAgents.map(commandCount))
  assert.deepEqual(afterReads, before, 'notify read-route calls add no command/run records')

  // The command fallback returns the exact same JSON structures (it now calls
  // the same shared notify helpers, so the comparison holds for the shape).
  const commandStatus = await callPanel(ctx, leadA, {
    action: 'notify-status',
    workspace: rootA,
    feature: 'alpha',
  })
  assert.equal(commandStatus.ok, true, commandStatus.text)
  assert.deepEqual(commandStatus.value, leadOwn.value)
  const commandQuiet = await callPanel(ctx, controller, { action: 'notify-quiet-hours' })
  assert.equal(commandQuiet.ok, true, commandQuiet.text)
  assert.deepEqual(commandQuiet.value, quiet.value)
})

test('the controller-session read returns the recorded controller id without writing and is null before a controller exists', async () => {
  const base = await freshDir('controller-session-read')
  const stateDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(stateDir, { recursive: true })
  const statePath = join(stateDir, 'portfolio-controller.json')
  await writeFile(statePath, JSON.stringify({ version: 1 }), 'utf8')

  const lead = await newAgent('route-controller-read-lead', base)
  const other = await newAgent('route-controller-read-other', base)
  const commandCount = async agent => (await agent.session.readEvents())
    .filter(event => event.type === 'command/run').length
  const beforeCommands = await Promise.all([commandCount(lead), commandCount(other)])
  const agentsBefore = ctx.agents.list().map(entry => entry.id).sort()

  // No controller yet: any live Session gets null; the read never creates an
  // Agent or a controller Session and writes nothing to the durable record.
  for (const reader of [lead, other]) {
    const missing = await readRoute({ sessionId: reader.id, action: 'controller-session' })
    assert.equal(missing.status, 200, missing.text)
    assert.equal(missing.value, null)
  }
  assert.equal(await readFile(statePath, 'utf8'), JSON.stringify({ version: 1 }), 'the missing read writes nothing')
  assert.deepEqual(ctx.agents.list().map(entry => entry.id).sort(), agentsBefore, 'the read creates no Agent')

  // Once the durable record has a controller, the read returns its payload.
  const controllerId = 'route-controller-read-controller'
  await writeFile(statePath, JSON.stringify({
    version: 1,
    controller: {
      sessionId: controllerId,
      name: 'portfolio-controller',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
      promptedAt: '2026-12-20T00:00:00.000Z',
    },
  }), 'utf8')
  const recorded = await readFile(statePath, 'utf8')
  for (const reader of [lead, other]) {
    const exists = await readRoute({ sessionId: reader.id, action: 'controller-session' })
    assert.equal(exists.status, 200, exists.text)
    assert.equal(exists.value.sessionId, controllerId)
    assert.equal(exists.value.name, 'portfolio-controller')
    assert.equal(exists.value.created, false)
    assert.equal(exists.value.prompted, true)
    assert.equal(exists.value.workspaceBound, false)
  }
  assert.equal(await readFile(statePath, 'utf8'), recorded, 'the existing read writes nothing')

  // Same permission boundary as the command: only a live Session through the
  // authenticated WebServer may read; the query takes no path or other field.
  const notLive = await readRoute({ sessionId: 'route-controller-read-missing', action: 'controller-session' })
  assert.equal(notLive.status, 404, notLive.text)
  assert.equal(notLive.value.error.code, 'session-not-live')
  assert.equal(ctx.agents.get('route-controller-read-missing'), undefined, 'the read never creates an Agent')
  const withPath = await readRoute({ sessionId: lead.id, action: 'controller-session', path: base })
  assert.equal(withPath.status, 400)
  assert.match(withPath.value.error.message, /controller-session read accepts no path/)
  const withFields = await readRoute({ sessionId: lead.id, action: 'controller-session', workspace: base })
  assert.equal(withFields.status, 400)
  assert.match(withFields.value.error.message, /accepts no workspace, feature, chatId, or threadId/)
  const url = readUrl({ sessionId: lead.id, action: 'controller-session' })
  const unauthenticated = await fetch(`${ctx.webServer.getOrigin()}${new URL(url).pathname}${new URL(url).search}`)
  await unauthenticated.body?.cancel()
  assert.ok(
    [401, 403, 503].includes(unauthenticated.status),
    `expected the required-admission route to reject an unauthenticated controller-session read, got ${unauthenticated.status}`,
  )

  const afterCommands = await Promise.all([commandCount(lead), commandCount(other)])
  assert.deepEqual(afterCommands, beforeCommands, 'controller-session reads write no command/run records')
})


/** A fake lark-cli that answers the dedicated-bot bot lookup and one owner p2p chat. */
async function installReadRouteFakeLarkCli(home, options) {
  const dir = await mkdtemp(join(home, 'fake-lark-read-route-'))
  const scriptPath = join(dir, 'lark-cli.mjs')
  await writeFile(scriptPath, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2)',
    `const botOpenId = ${JSON.stringify(options.botOpenId)}`,
    `const chatId = ${JSON.stringify(options.chatId)}`,
    `const name = ${JSON.stringify(options.name)}`,
    "if (args.includes('/open-apis/bot/v3/info')) {",
    "  process.stdout.write(JSON.stringify({ ok: true, identity: 'bot', data: { open_id: botOpenId } }))",
    "} else if (args.includes('+chat-list')) {",
    "  process.stdout.write(JSON.stringify({ ok: true, identity: 'user', data: { has_more: false, chats: [",
    "    { chat_id: chatId, chat_mode: 'p2p', chat_status: 'normal', name, p2p_target_type: 'bot', p2p_target_id: botOpenId },",
    '  ] } }))',
    '} else {',
    "  process.stdout.write(JSON.stringify({ ok: true }))",
    '}',
  ].join('\n') + '\n', 'utf8')
  await chmod(scriptPath, 0o755)
  return scriptPath
}

test('the read route serves controller-feishu-binding-status for the current controller only and writes nothing', async () => {
  const base = await freshDir('binding-read-route')
  const stateDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(stateDir, { recursive: true })
  const controllerStatePath = join(stateDir, 'portfolio-controller.json')
  const bindingPath = join(stateDir, 'controller-feishu-binding.json')
  const controllerId = 'route-binding-controller'
  const controllerRecord = sessionId => JSON.stringify({
    version: 1,
    controller: { sessionId, name: 'portfolio-controller' },
  })
  await writeFile(controllerStatePath, controllerRecord(controllerId), 'utf8')

  const controller = await newAgent(controllerId, base)
  const lead = await newAgent('route-binding-lead', base)
  const worker = await newAgent('route-binding-worker', base, { origin: 'subagent' })
  const commandCount = async agent => (await agent.session.readEvents())
    .filter(event => event.type === 'command/run').length
  const readerAgents = [controller, lead, worker]
  const agentsBefore = ctx.agents.list().map(entry => entry.id).sort()
  const commandsBefore = await Promise.all(readerAgents.map(commandCount))
  const stateBefore = await snapshotDirectory(stateDir)

  // The controller reads the command's payload: no dedicated bot is configured
  // in this Host, so the persisted state is unset and the candidate discovery
  // reports its own readable failure while the read still succeeds.
  const route = await readRoute({ sessionId: controllerId, action: 'controller-feishu-binding-status' })
  assert.equal(route.status, 200, route.text)
  assert.equal(route.value.action, 'controller-feishu-binding-status')
  assert.equal(route.value.bound, false)
  assert.equal(route.value.state, 'unset')
  assert.match(route.value.unboundReason, /No controller Feishu binding has been saved yet/)
  assert.equal('binding' in route.value, false, 'an unbound read carries no binding')
  assert.equal('profile' in route.value, false, 'this Host configures no dedicated-bot profile')
  assert.equal('botOpenId' in route.value, false)
  assert.deepEqual(route.value.candidates, [])
  assert.equal(route.value.candidatesError.code, 'profile-unconfigured')
  assert.match(route.value.candidatesError.message, /notify\.larkCli\.profile is not configured/)
  assert.match(route.value.message, /unbound/)
  assert.match(route.value.message, /Candidates unavailable/)

  // A Session that is not the current controller gets the command's refusal.
  const leadRead = await readRoute({ sessionId: lead.id, action: 'controller-feishu-binding-status' })
  assert.equal(leadRead.status, 403, leadRead.text)
  assert.equal(leadRead.value.error.code, 'not-main-session')
  assert.match(leadRead.value.error.message, /not-main-session/)
  assert.match(leadRead.value.error.message, /not the current Portfolio Controller/)

  // The read takes no request field at all: chatId belongs to the bind write,
  // and a path / Workspace would name a scope this global read never has.
  const withPath = await readRoute({
    sessionId: controllerId,
    action: 'controller-feishu-binding-status',
    path: base,
  })
  assert.equal(withPath.status, 400, withPath.text)
  assert.match(withPath.value.error.message, /controller-feishu-binding-status read accepts no path/)
  for (const extra of [
    { workspace: base },
    { feature: 'demo' },
    { chatId: 'oc_one' },
    { chatId: 'oc_one', threadId: 't1' },
  ]) {
    const withField = await readRoute({
      sessionId: controllerId,
      action: 'controller-feishu-binding-status',
      ...extra,
    })
    assert.equal(withField.status, 400, withField.text)
    assert.match(withField.value.error.message, /controller-feishu-binding-status accepts no request fields/)
  }

  // The existing admission errors are unchanged.
  const missingSession = await readRoute({ action: 'controller-feishu-binding-status' })
  assert.equal(missingSession.status, 400)
  assert.equal(missingSession.value.error.code, 'invalid-request')
  const notLive = await readRoute({
    sessionId: 'route-binding-status-missing',
    action: 'controller-feishu-binding-status',
  })
  assert.equal(notLive.status, 404, notLive.text)
  assert.equal(notLive.value.error.code, 'session-not-live')
  assert.equal(ctx.agents.get('route-binding-status-missing'), undefined, 'the read never creates an Agent')

  // The three binding writes stay on the command bridge: the read route
  // accepts none of them and no alternative write action exists.
  for (const writeAction of [
    'controller-feishu-binding-bind',
    'controller-feishu-binding-unbind',
    'controller-feishu-binding-rebind',
  ]) {
    const refused = await readRoute({ sessionId: controllerId, action: writeAction })
    assert.equal(refused.status, 400, refused.text)
    assert.match(refused.value.error.message, /Unsupported Workspace read action/)
  }
  const bindWithChat = await readRoute({
    sessionId: controllerId,
    action: 'controller-feishu-binding-bind',
    chatId: 'oc_one',
  })
  assert.equal(bindWithChat.status, 400, bindWithChat.text)

  // The binding read is read-only: no command/run record, no Agent, no binding
  // file and no notification / authorization / ticket / run file.
  assert.deepEqual(ctx.agents.list().map(entry => entry.id).sort(), agentsBefore, 'the reads create no Agent')
  assert.deepEqual(
    await Promise.all(readerAgents.map(commandCount)),
    commandsBefore,
    'binding read-route calls add no command/run records',
  )
  assert.deepEqual(await snapshotDirectory(stateDir), stateBefore, 'the reads change no plugin data file')
  await assert.rejects(readFile(bindingPath, 'utf8'), /ENOENT/, 'the read never creates the binding file')
  assert.equal(await readFile(controllerStatePath, 'utf8'), controllerRecord(controllerId))

  // The command entry returns the identical payload; both call the one
  // binding-management status operation.
  const command = await callPanel(ctx, controller, { action: 'controller-feishu-binding-status' })
  assert.equal(command.ok, true, command.text)
  assert.deepEqual(command.value, route.value, 'the read route returns the exact command payload')

  // A subagent-origin Session is not a human command source even when the
  // durable record names it as the controller: the command's `not-human-source`
  // refusal, and still no discovery and no write.
  await writeFile(controllerStatePath, controllerRecord(worker.id), 'utf8')
  const subagentRead = await readRoute({ sessionId: worker.id, action: 'controller-feishu-binding-status' })
  assert.equal(subagentRead.status, 403, subagentRead.text)
  assert.equal(subagentRead.value.error.code, 'not-human-source')
  assert.match(subagentRead.value.error.message, /not-human-source/)
  assert.deepEqual(
    await snapshotDirectory(stateDir),
    { ...stateBefore, 'portfolio-controller.json': controllerRecord(worker.id) },
    'the refused subagent read changes no other plugin data file',
  )
  await writeFile(controllerStatePath, controllerRecord(controllerId), 'utf8')
})

test('the read route returns the bound controller binding exactly as the command does', async () => {
  const boundHost = await openRealHost({ extraPatch: WEBSERVER_PATCH })
  const boundHandles = []
  try {
    const boundCtx = boundHost.ctx
    const profile = 'read-route-dedicated-bot'
    const botOpenId = 'ou_read_route_bot'
    const chatId = 'oc_read_route_chat'
    const base = await mkdtemp(join(boundHost.home, 'binding-bound-read-'))
    const dataDir = join(boundHost.home, 'data', 'dsh-superagent-workbench')
    await mkdir(dataDir, { recursive: true })
    const controllerId = 'route-binding-bound-controller'
    await writeFile(join(dataDir, 'portfolio-controller.json'), JSON.stringify({
      version: 1,
      controller: { sessionId: controllerId, name: 'portfolio-controller' },
    }), 'utf8')
    const bindingPath = join(dataDir, 'controller-feishu-binding.json')
    const boundStateText = JSON.stringify({
      version: 1,
      role: 'controller',
      status: 'bound',
      binding: {
        kind: 'p2p',
        conversation: { chatId },
        profile,
        botOpenId,
        source: 'manual',
        boundAt: '2026-12-30T00:00:00.000Z',
      },
    }, null, 2)
    await writeFile(bindingPath, boundStateText, 'utf8')
    const scriptPath = await installReadRouteFakeLarkCli(boundHost.home, {
      botOpenId,
      chatId,
      name: 'Read route bot',
    })
    await boundCtx.plugin(pluginModule, pluginModule.Config({
      notify: { larkCli: { transport: 'lark-cli', command: scriptPath, profile } },
    }))
    await waitForRoute(boundCtx)
    const handle = await boundCtx.agents.create({
      sessionId: controllerId,
      meta: { cwd: base },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    boundHandles.push(handle)
    const controller = handle.agent
    const commandCount = async () => (await controller.session.readEvents())
      .filter(event => event.type === 'command/run').length
    const agentsBefore = boundCtx.agents.list().map(entry => entry.id).sort()
    const commandsBefore = await commandCount()

    // A bound state for the configured dedicated-bot profile: the read route
    // returns the persisted binding plus the discovered owner p2p candidate.
    const read = await readRoute(
      { sessionId: controllerId, action: 'controller-feishu-binding-status' },
      { ctx: boundCtx },
    )
    assert.equal(read.status, 200, read.text)
    assert.equal(read.value.action, 'controller-feishu-binding-status')
    assert.equal(read.value.bound, true)
    assert.equal(read.value.state, 'bound')
    assert.equal(read.value.binding.chatId, chatId)
    assert.equal(read.value.binding.profile, profile)
    assert.equal(read.value.binding.botOpenId, botOpenId)
    assert.equal(read.value.binding.source, 'manual')
    assert.equal(read.value.profile, profile)
    assert.equal(read.value.botOpenId, botOpenId)
    assert.deepEqual(read.value.candidates, [{ chatId, name: 'Read route bot' }])
    assert.equal('candidatesError' in read.value, false)
    assert.match(read.value.message, /Controller Feishu binding: chat oc_read_route_chat/)

    assert.equal(await commandCount(), commandsBefore, 'the binding read adds no command record')
    assert.deepEqual(boundCtx.agents.list().map(entry => entry.id).sort(), agentsBefore, 'the binding read creates no Agent')
    assert.equal(await readFile(bindingPath, 'utf8'), boundStateText, 'the read never rewrites the binding file')

    // The command entry returns the identical payload for the same Host state.
    const command = await callPanel(boundCtx, controller, { action: 'controller-feishu-binding-status' })
    assert.equal(command.ok, true, command.text)
    assert.deepEqual(command.value, read.value, 'the read route returns the exact command payload')
    assert.equal(await readFile(bindingPath, 'utf8'), boundStateText, 'neither entry writes the binding file')
  } finally {
    for (const handle of boundHandles.reverse()) await handle.dispose()
    await boundHost.close()
  }
})
