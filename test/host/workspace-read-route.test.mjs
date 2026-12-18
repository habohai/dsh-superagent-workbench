import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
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
const handles = []

before(async () => {
  host = await openRealHost({ extraPatch: WEBSERVER_PATCH })
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  await waitForRoute()
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function newAgent(sessionId, cwd) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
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
  const response = await ctx.webServer.readResource(
    new Request(readUrl(query, options.path ?? pluginModule.WORKSPACE_PANEL_READ_PATH), {
      method: options.method ?? 'GET',
    }),
    ctx.connection.browserPeer,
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

async function waitForRoute() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await readRoute({ sessionId: 'route-ready-probe', action: 'overview' })
    if (result.response.headers.get('content-type')?.includes('application/json') === true) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('the Superagent Workbench read route was not registered')
}

test('the optional WebServer route reuses overview and init-status without logging a command', async () => {
  const base = await freshDir('read-route')
  const root = join(base, 'feat-read-route')
  const agent = await newAgent('route-overview-agent', base)
  const created = await callTool(ctx, agent, TOOL, {
    action: 'create',
    path: root,
    title: 'Read Route Workspace',
  })
  assert.equal(created.isError, false, created.text)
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
  assert.equal(status.value.init.promptShown, true)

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
  const agent = await newAgent('route-need-you-agent', base)
  const created = await callTool(ctx, agent, TOOL, {
    action: 'create',
    path: root,
    title: 'Need You Workspace',
  })
  assert.equal(created.isError, false, created.text)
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
    ctx.workspaceRegistry.list().some(project => project.path.endsWith('feat-never-created')),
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
