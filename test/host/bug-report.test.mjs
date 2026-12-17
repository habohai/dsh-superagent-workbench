import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool } from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'

let host
let ctx
let pluginModule
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function newAgent(sessionId, cwd, meta = {}) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd, ...meta },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  handles.push(handle)
  return handle.agent
}

async function createBoundWorkspace(label) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const workspace = join(base, 'workspace')
  const agent = await newAgent(`${label}-main`, base)
  const created = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'create',
    path: workspace,
    title: `${label} workbench`,
  })
  assert.equal(created.isError, false, created.text)
  return { workspace, agent }
}

async function writeTicket(workspace, feature, fileName, content) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
}

async function callTask(agent, args) {
  return await callTool(ctx, agent, TASK_TOOL, args)
}

const doneTicket = `# 01: Build save button

**What to build:** Build the save button.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** done
**Worker:** none
**Reports:** 1:done

## Executions

<!-- Execution reports append below this line. -->
`

test('reports a bug into a dispatchable local ticket and lists near matches without blocking creation', async () => {
  const { workspace, agent } = await createBoundWorkspace('bug-report')
  const originalPath = await writeTicket(workspace, 'demo', '01-save-button.md', doneTicket)
  const originalBefore = await readFile(originalPath, 'utf8')
  await writeTicket(
    workspace,
    'demo',
    '02-form-data.md',
    '# 02: Form data disappears on save\n\n**What to build:** Fix it.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n\n**Kind:** bug\n**Regression of:** demo/01\n',
  )
  await writeTicket(
    workspace,
    'demo',
    '03-save-button.md',
    '# 03: Save button loses input\n\n**What to build:** Fix it.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n',
  )
  await writeTicket(
    workspace,
    'demo',
    '04-pending.md',
    '# 04: Pending origin\n\n**What to build:** Still running.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n\n**Execution:** pending\n',
  )
  const beforeFiles = (await readdir(join(workspace, '.scratch', 'demo', 'issues'))).sort()

  const matches = await callTask(agent, {
    action: 'bug_matches',
    feature: 'demo',
    title: 'Save button loses input',
    phenomenon: 'The save button clears the form.',
    regressionOf: 'demo/01',
  })
  assert.equal(matches.isError, false, matches.text)
  assert.equal(matches.result.value.matches[0].id, 'demo/02',
    'the same Regression of ticket is listed first even when its text is less similar')
  assert.equal(matches.result.value.matches[0].sameRegression, true)
  assert.equal(matches.result.value.matches[1].id, 'demo/03',
    'the text-similar ticket follows the same-Regression ticket')
  assert.equal(matches.result.value.matches[1].sameRegression, false)
  assert.match(matches.text, /informational only, creation is not blocked/)

  const baseArgs = {
    action: 'report_bug',
    feature: 'demo',
    title: 'Save button loses input',
    phenomenon: 'The save button clears the form.',
    reproduction: '1) open the form 2) type a value 3) press Save',
    expected: 'The value is saved.',
    actual: 'The form clears.',
  }
  const noRegression = await callTask(agent, { ...baseArgs, regressionOf: '无' })
  assert.equal(noRegression.isError, true)
  assert.match(noRegression.text, /discovery source/i)

  const missing = await callTask(agent, { ...baseArgs, regressionOf: 'demo/99' })
  assert.equal(missing.isError, true)
  assert.match(missing.text, /not found/i)

  const notDone = await callTask(agent, { ...baseArgs, regressionOf: 'demo/04' })
  assert.equal(notDone.isError, true)
  assert.match(notDone.text, /pending|not done/i)

  const invalidRegression = await callTask(agent, { ...baseArgs, regressionOf: 'the deploy last week' })
  assert.equal(invalidRegression.isError, true)
  assert.match(invalidRegression.text, /Invalid Regression of/i)

  const missingPhenomenon = await callTask(agent, { ...baseArgs, phenomenon: ' ', regressionOf: 'demo/01' })
  assert.equal(missingPhenomenon.isError, true)
  assert.match(missingPhenomenon.text, /Phenomenon is required/i)

  assert.deepEqual(
    (await readdir(join(workspace, '.scratch', 'demo', 'issues'))).sort(),
    beforeFiles,
    'every rejected report leaves the issues directory unchanged',
  )

  const created = await callTask(agent, { ...baseArgs, regressionOf: 'demo/01' })
  assert.equal(created.isError, false, created.text)
  assert.equal(created.result.value.changed, true)
  assert.equal(created.result.value.task.kind, 'bug')
  assert.equal(created.result.value.task.regressionOf, 'demo/01')
  assert.equal(created.result.value.task.triageStatus, 'ready-for-agent')
  assert.equal(created.result.value.task.execution, 'pending')
  assert.equal(created.result.value.task.blockedBy, 'None (can start immediately)')
  assert.equal(created.result.value.task.ready, true, 'a new bug ticket is immediately dispatchable')
  assert.equal(created.result.value.task.eligibility, 'ready')
  assert.ok(created.result.value.matches.some(match => match.id === 'demo/02'))
  assert.match(created.result.value.file, /^\.scratch\/demo\/issues\/05-.+\.md$/)

  const ticketPath = join(workspace, created.result.value.file)
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Kind:\*\* bug$/m)
  assert.match(ticket, /^\*\*Regression of:\*\* demo\/01$/m)
  assert.match(ticket, /^\*\*Status:\*\* ready-for-agent$/m)
  assert.match(ticket, /^\*\*Blocked by:\*\* None \(can start immediately\)$/m)
  assert.match(ticket, /^\*\*Phenomenon:\*\* The save button clears the form\.$/m)
  assert.match(ticket, /^\*\*Reproduction:\*\* 1\) open the form 2\) type a value 3\) press Save$/m)
  assert.match(ticket, /^\*\*Expected:\*\* The value is saved\.$/m)
  assert.match(ticket, /^\*\*Actual:\*\* The form clears\.$/m)
  assert.match(ticket, /^\*\*Originating Task:\*\* demo\/01$/m)
  assert.equal(ticket.includes('docs/bugs'), false)

  assert.equal(await readFile(originalPath, 'utf8'), originalBefore,
    'the original done Task is never rewritten')

  const readiness = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readiness.isError, false, readiness.text)
  assert.ok(readiness.result.value.ready.includes(created.result.value.task.id),
    'the new bug ticket enters the dispatchable frontier directly')

  const untraceable = await callTask(agent, {
    ...baseArgs,
    title: 'Intermittent 502 from the save endpoint',
    phenomenon: 'The save endpoint sometimes returns 502.',
    regressionOf: '无',
    discoverySource: 'User report on 2026-12-17 after the latest deploy.',
  })
  assert.equal(untraceable.isError, false, untraceable.text)
  const untraceableTicket = await readFile(join(workspace, untraceable.result.value.file), 'utf8')
  assert.match(untraceableTicket, /^\*\*Regression of:\*\* 无$/m)
  assert.match(untraceableTicket, /^\*\*Discovery source:\*\* User report on 2026-12-17 after the latest deploy\.$/m)
  assert.match(untraceableTicket, /^\*\*Originating Task:\*\* 无$/m)
  assert.equal(untraceable.result.value.task.ready, true)
})

test('flags malformed bug tickets on read without breaking old tickets', async () => {
  const { workspace, agent } = await createBoundWorkspace('bug-read')
  await writeTicket(workspace, 'demo', '01-good.md', doneTicket)
  await writeTicket(
    workspace,
    'demo',
    '02-pending.md',
    '# 02: Pending task\n\n**What to build:** Later.\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n',
  )
  await writeTicket(
    workspace,
    'demo',
    '03-not-done.md',
    '# 03: Bad regression\n\n**What to build:** Fix it.\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n'
      + '**Kind:** bug\n**Regression of:** demo/02\n',
  )
  await writeTicket(
    workspace,
    'demo',
    '04-no-source.md',
    '# 04: Missing source\n\n**What to build:** Fix it.\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n'
      + '**Kind:** bug\n**Regression of:** 无\n',
  )
  await writeTicket(
    workspace,
    'demo',
    '05-ghost.md',
    '# 05: Ghost regression\n\n**What to build:** Fix it.\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n'
      + '**Kind:** bug\n**Regression of:** demo/99\n',
  )
  await writeTicket(
    workspace,
    'demo',
    '06-no-regression.md',
    '# 06: No regression field\n\n**What to build:** Fix it.\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n'
      + '**Kind:** bug\n',
  )

  const listed = await callTask(agent, { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  const byId = new Map(listed.result.value.tasks.map(task => [task.id, task]))

  assert.equal(byId.get('demo/01').kind, undefined, 'an old ticket parses as a normal Task')
  assert.equal(byId.get('demo/01').eligibility, 'not-pending')
  assert.equal(byId.get('demo/01').errors.length, 0)

  assert.equal(byId.get('demo/03').kind, 'bug')
  assert.equal(byId.get('demo/03').eligibility, 'ineligible')
  assert.match(byId.get('demo/03').errors.join(' '), /demo\/02 is pending, not done/i)

  assert.equal(byId.get('demo/04').eligibility, 'ineligible')
  assert.match(byId.get('demo/04').errors.join(' '), /no recorded discovery source/i)

  assert.equal(byId.get('demo/05').eligibility, 'ineligible')
  assert.match(byId.get('demo/05').errors.join(' '), /not found/i)

  assert.equal(byId.get('demo/06').eligibility, 'ineligible')
  assert.match(byId.get('demo/06').errors.join(' '), /no Regression of/i)

  assert.match(listed.text, /ticket error on demo\/03/)
  assert.match(listed.text, /ticket error on demo\/05/)
})
