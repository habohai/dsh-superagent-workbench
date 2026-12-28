import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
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
let adapterDispose
const handles = []

before(async () => {
  host = await openRealHost()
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

async function createBoundWorkspace(label) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const workspace = join(base, 'workspace')
  const initiator = await newAgent(`${label}-main`, base)
  const created = await callTool(ctx, initiator, WORKSPACE_TOOL, {
    action: 'create',
    path: workspace,
    title: `${label} workbench`,
  })
  assert.equal(created.isError, false, created.text)
  // The initiator is not bound: the Host bound a fresh Domain Lead Session,
  // which is the one Task tools must be called from.
  const planningSessionId = created.result.value.workspace.planningSessionId
  assert.ok(planningSessionId)
  assert.notEqual(planningSessionId, `${label}-main`)
  const agent = ctx.agents.get(planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  return { workspace, agent, initiator, planningSessionId }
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

test('reports a bug into a draft local ticket and lists near matches without blocking creation', async () => {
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
  // Injection A is silent when the experience pool has no related record: an
  // empty list, an empty hint, and no extra line in the existing message.
  assert.deepEqual(matches.result.value.experience, [])
  assert.equal(matches.result.value.experienceHint, '')
  assert.equal(matches.text.includes('touched before'), false)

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
  assert.equal(created.result.value.task.execution, 'draft')
  assert.equal(created.result.value.task.blockedBy, 'None (can start immediately)')
  assert.equal(created.result.value.task.ready, false, 'a new bug ticket starts as a draft, not dispatchable')
  assert.equal(created.result.value.task.eligibility, 'not-pending')
  assert.ok(created.result.value.matches.some(match => match.id === 'demo/02'))
  assert.match(created.result.value.file, /^\.scratch\/demo\/issues\/05-.+\.md$/)
  assert.match(created.result.value.message, /Execution: draft/,
    'the report_bug success message says the new ticket is a draft')
  assert.match(created.result.value.message, /stays draft until the human explicitly says/,
    'the report_bug success message keeps the ticket draft until the human approves')
  assert.match(created.result.value.message, /ask the human whether/,
    'the report_bug success message tells the Domain Lead to ask the human first')
  assert.match(created.result.value.message, /superagent_task action set_execution/)
  assert.ok(created.result.value.message.includes(`task ${created.result.value.task.id} and state pending`),
    'the report_bug success message tells the Domain Lead which set_execution pending call finalises the ticket')
  assert.match(created.result.value.message, /do not present \/workspace-dispatch as the next step until it is pending/)
  assert.deepEqual(created.result.value.lateDependencyHints, [],
    'no regression/acceptance candidate: the result carries an empty list and no hint text')
  assert.equal(created.result.value.message.includes('Late-dependency'), false)
  assert.deepEqual(created.result.value.experience, [],
    'an empty experience pool injects nothing into the ticket write')
  assert.equal(created.result.value.experienceHint, '')
  assert.equal(created.result.value.message.includes('touched before'), false)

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
  assert.equal(ticket.includes('**External:**'), false,
    'creating a bug ticket never pushes to an external tracker')

  assert.equal(await readFile(originalPath, 'utf8'), originalBefore,
    'the original done Task is never rewritten')

  const readiness = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readiness.isError, false, readiness.text)
  assert.equal(readiness.result.value.ready.includes(created.result.value.task.id), false,
    'the new bug ticket is a draft and is not on the dispatchable frontier')

  const finalised = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: created.result.value.task.id,
    state: 'pending',
  })
  assert.equal(finalised.isError, false, finalised.text)
  assert.equal(finalised.result.value.task.execution, 'pending')
  assert.equal(finalised.result.value.task.ready, true, 'set_execution pending finalises the draft ticket')
  const readinessAfter = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.ok(readinessAfter.result.value.ready.includes(created.result.value.task.id),
    'the finalised bug ticket enters the dispatchable frontier')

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
  assert.equal(untraceable.result.value.task.execution, 'draft')
  assert.equal(untraceable.result.value.task.ready, false)
})

test('report_bug hints at a pending regression/acceptance ticket and leaves its Blocked by unchanged', async () => {
  const { workspace, agent } = await createBoundWorkspace('bug-late-dependency')
  await writeTicket(workspace, 'demo', '01-save-button.md', doneTicket)
  const candidatePath = await writeTicket(workspace, 'demo', '12-regression-acceptance.md', `# 12: 回归与验收

**What to build:** Verify the regression and acceptance scope.

**Blocked by:** 01

**Status:** ready-for-agent

**Execution:** pending
**Worker:** none
**Reports:** none

## Executions

<!-- Execution reports append below this line. -->
`)
  const candidateBefore = await readFile(candidatePath, 'utf8')

  const created = await callTask(agent, {
    action: 'report_bug',
    feature: 'demo',
    title: 'Host fixture fails',
    phenomenon: 'The existing host fixture stops matching.',
    reproduction: '1) run the host test 2) observe the mismatch',
    expected: 'The fixture keeps matching.',
    actual: 'The fixture fails.',
    regressionOf: 'demo/01',
  })
  assert.equal(created.isError, false, created.text)
  assert.equal(created.result.value.task.id, 'demo/13')
  assert.equal(created.result.value.changed, true, 'the hint does not block or undo ticket creation')

  const hints = created.result.value.lateDependencyHints
  assert.equal(hints.length, 1)
  assert.equal(hints[0].newTicket, 'demo/13')
  assert.deepEqual(hints[0].candidates.map(candidate => candidate.id), ['demo/12'])
  assert.equal(hints[0].candidates[0].execution, 'pending')
  assert.match(hints[0].hint, /demo\/12/)
  assert.match(hints[0].hint, /demo\/13/)
  assert.match(hints[0].hint, /Blocked by/)
  assert.ok(created.result.value.message.includes(hints[0].hint),
    'the tool message carries the read-only late-dependency hint')
  assert.equal(await readFile(candidatePath, 'utf8'), candidateBefore,
    'the candidate Blocked by is never rewritten; the Domain Lead must add demo/13 by hand')

  const newTicket = await readFile(join(workspace, created.result.value.file), 'utf8')
  assert.match(newTicket, /^\*\*Blocked by:\*\* None \(can start immediately\)$/m)
})

test('push_issue names a missing credential and leaves the local ticket unchanged', async () => {
  const { workspace, agent } = await createBoundWorkspace('bug-push')
  await writeTicket(workspace, 'demo', '01-save-button.md', doneTicket)
  const bugTicket = `# 02: Save button loses input

**What to build:** Fix the reported bug: Save button loses input

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Kind:** bug
**Regression of:** demo/01

## Bug report

**Phenomenon:** The save button clears the form.
**Reproduction:** 1) open the form 2) type a value 3) press Save
**Expected:** The value is saved.
**Actual:** The form clears.
**Originating Task:** demo/01
`
  const ticketPath = await writeTicket(workspace, 'demo', '02-save-button.md', bugTicket)
  const before = await readFile(ticketPath, 'utf8')

  const repo = join(workspace, 'repo')
  await mkdir(repo, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['remote', 'add', 'origin', 'git@gitee.com:acme/widgets.git'], {
    cwd: repo,
    stdio: 'ignore',
  })

  // Hide every real credential source: the process environment, the temp
  // DSH credential store (empty for this host), and the gitee/gh/glab CLIs.
  const bin = await mkdtemp(join(host.home, 'push-bin-'))
  const gitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  await symlink(gitPath, join(bin, 'git'))
  const credentialEnv = ['GITEE_TOKEN', 'GITEE_ACCESS_TOKEN', 'GITEE_API_TOKEN']
  const savedEnv = new Map([['PATH', process.env.PATH], ...credentialEnv.map(key => [key, process.env[key]])])
  process.env.PATH = bin
  for (const key of credentialEnv) delete process.env[key]
  let pushed
  try {
    pushed = await callTask(agent, { action: 'push_issue', feature: 'demo', task: 'demo/02' })
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  assert.equal(pushed.isError, true, pushed.text)
  assert.match(pushed.text, /No Gitee credential/i)
  assert.match(pushed.text, /GITEE_TOKEN/)
  assert.match(pushed.text, /gitee auth login/)
  assert.match(pushed.text, /No external issue was created/i)
  assert.equal(await readFile(ticketPath, 'utf8'), before,
    'a failed push must not add an External entry or change the ticket')
})

test('a human-triggered push writes External through the real Task operations and is idempotent', async () => {
  const { workspace, agent } = await createBoundWorkspace('bug-push-ok')
  await writeTicket(workspace, 'demo', '01-save-button.md', doneTicket)
  const ticketPath = await writeTicket(workspace, 'demo', '02-save-button.md', `# 02: Save button loses input

**What to build:** Fix the reported bug: Save button loses input

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Kind:** bug
**Regression of:** demo/01

## Bug report

**Phenomenon:** The save button clears the form.
**Reproduction:** 1) open the form 2) type a value 3) press Save
**Expected:** The value is saved.
**Actual:** The form clears.
**Originating Task:** demo/01
`)
  const repo = join(workspace, 'repo')
  await mkdir(repo, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['remote', 'add', 'origin', 'git@gitee.com:acme/widgets.git'], {
    cwd: repo,
    stdio: 'ignore',
  })

  const load = async (name) => await import(
    pathToFileURL(join(host.workspace, 'lib', name)).href
  )
  const { WorkspaceStore } = await load('workspace-store.js')
  const { createWorkspaceOperations } = await load('workspace-operations.js')
  const { createTaskOperations } = await load('task-operations.js')
  const { createExternalIssueOperations } = await load('external-issue-operations.js')
  const { createGitRunner } = await load('git-runner.js')

  const store = new WorkspaceStore()
  const workspaceOperations = createWorkspaceOperations(ctx, store)
  const taskOperations = createTaskOperations(ctx, workspaceOperations)
  const requests = []
  const externalOperations = createExternalIssueOperations(ctx, {
    workspace: workspaceOperations,
    tasks: taskOperations,
    git: createGitRunner({ timeoutMs: 10_000, concurrency: 1 }),
    resolveToken: async () => ({ value: 'secret-token', source: 'test' }),
    transport: async (request) => {
      requests.push(request)
      return {
        status: 201,
        body: JSON.stringify({
          number: 7,
          html_url: 'https://gitee.com/acme/widgets/issues/7',
        }),
      }
    },
  })

  const first = await externalOperations.push({ agent, feature: 'demo', task: 'demo/02' })
  assert.equal(first.created, true)
  assert.equal(first.updated, false)
  assert.deepEqual(first.external, {
    platform: 'gitee',
    ownerRepo: 'acme/widgets',
    number: '7',
    url: 'https://gitee.com/acme/widgets/issues/7',
  })
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].headers.Authorization, 'token secret-token')
  assert.equal(requests[0].url.includes('secret-token'), false)
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*External:\*\* gitee:acme\/widgets#7 https:\/\/gitee\.com\/acme\/widgets\/issues\/7$/m)
  assert.match(ticket, /^\*\*Kind:\*\* bug$/m)

  const second = await externalOperations.push({ agent, feature: 'demo', task: 'demo/02' })
  assert.equal(second.created, false)
  assert.equal(second.updated, true)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].method, 'PATCH')
  assert.equal(requests[1].url, 'https://gitee.com/api/v5/repos/acme/widgets/issues/7')
  const afterSecond = await readFile(ticketPath, 'utf8')
  assert.equal((afterSecond.match(/^\*\*External:\*\*/gm) ?? []).length, 1,
    'pushing again updates the recorded issue instead of adding a second External entry')
})

test('flags malformed bug tickets on read without breaking old tickets', async () => {
  const { workspace, agent } = await createBoundWorkspace('bug-read')
  await writeTicket(workspace, 'demo', '01-good.md', doneTicket)
  await writeTicket(
    workspace,
    'demo',
    '02-pending.md',
    '# 02: Pending task\n\n**What to build:** Later.\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Execution:** pending\n',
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

test('import actions reject malformed references and an unconfirmed write', async () => {
  const { workspace, agent } = await createBoundWorkspace('bug-import-gate')
  await writeTicket(workspace, 'demo', '01-save-button.md', doneTicket)

  const malformed = await callTask(agent, {
    action: 'import_issue_preview',
    feature: 'demo',
    issue: 'https://gitee.com/acme/widgets/pulls/1',
  })
  assert.equal(malformed.isError, true, malformed.text)
  assert.match(malformed.text, /pull\/merge request/i)

  const unconfirmed = await callTask(agent, {
    action: 'import_issue_apply',
    feature: 'demo',
    issue: 'https://gitee.com/acme/widgets/issues/42',
    verdict: 'yes',
    reasoning: 'src/task-tools.ts:517 drops the save value before the persist call.',
    references: ['src/task-tools.ts:517'],
  })
  assert.equal(unconfirmed.isError, true, unconfirmed.text)
  assert.match(unconfirmed.text, /not confirmed|confirmed: true/i)
  assert.deepEqual(
    await readdir(join(workspace, '.scratch', 'demo', 'issues')),
    ['01-save-button.md'],
    'nothing is written before confirmation',
  )
})

test('a human-confirmed import writes one local bug ticket and is idempotent', async () => {
  const { workspace, agent } = await createBoundWorkspace('bug-import')
  const originPath = await writeTicket(workspace, 'demo', '01-save-button.md', doneTicket)
  const originBefore = await readFile(originPath, 'utf8')

  const load = async (name) => await import(pathToFileURL(join(host.workspace, 'lib', name)).href)
  const { WorkspaceStore } = await load('workspace-store.js')
  const { createWorkspaceOperations } = await load('workspace-operations.js')
  const { createTaskOperations } = await load('task-operations.js')
  const { createExternalIssueImportOperations } = await load('external-issue-import-operations.js')
  const { createGitRunner } = await load('git-runner.js')

  const store = new WorkspaceStore()
  const workspaceOperations = createWorkspaceOperations(ctx, store)
  const taskOperations = createTaskOperations(ctx, workspaceOperations)
  const requests = []
  const issuePayload = (overrides = {}) => ({
    status: 200,
    body: JSON.stringify({
      number: 42,
      title: 'Save button loses input',
      body: 'The save button clears the form.',
      state: 'open',
      user: { login: 'alice', name: 'Alice' },
      html_url: 'https://gitee.com/acme/widgets/issues/42',
      ...overrides,
    }),
  })
  const responses = [
    issuePayload(),
    issuePayload(),
    issuePayload({
      number: 43,
      title: 'Second imported issue',
      html_url: 'https://gitee.com/acme/widgets/issues/43',
    }),
    issuePayload({
      number: 43,
      title: 'Second imported issue',
      html_url: 'https://gitee.com/acme/widgets/issues/43',
    }),
  ]
  const importOperations = createExternalIssueImportOperations(ctx, {
    workspace: workspaceOperations,
    tasks: taskOperations,
    git: createGitRunner({ timeoutMs: 10_000, concurrency: 1 }),
    resolveToken: async () => ({ value: 'secret-token', source: 'test' }),
    transport: async (request) => {
      requests.push(request)
      const next = responses.shift()
      if (next === undefined) throw new Error(`unexpected request ${request.method} ${request.url}`)
      return next
    },
    now: () => new Date('2026-12-17T08:00:00.000Z'),
  })

  const issueUrl = 'https://gitee.com/acme/widgets/issues/42'
  const previewed = await importOperations.preview({ agent, feature: 'demo', issue: issueUrl })
  assert.equal(previewed.status, 'fetched')
  assert.equal(previewed.title, 'Save button loses input')
  assert.equal(previewed.commentsFetched, false)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'GET')
  assert.equal(
    await readFile(originPath, 'utf8'),
    originBefore,
    'the preview writes nothing and never rewrites an existing ticket',
  )

  const applied = await importOperations.apply({
    agent,
    feature: 'demo',
    issue: issueUrl,
    verdict: 'yes',
    reasoning: 'src/task-tools.ts:517 drops the save value before the persist call.',
    references: ['src/task-tools.ts:517'],
    approvalToken: previewed.approvalToken,
    confirmed: true,
  })
  assert.equal(applied.outcome, 'created')
  assert.equal(applied.task.kind, 'bug')
  assert.equal(applied.task.regressionOf, '无')
  assert.equal(applied.task.execution, 'draft')
  assert.equal(applied.task.ready, false, 'an imported bug ticket is created as a draft')
  assert.equal(applied.task.eligibility, 'not-pending')
  assert.match(applied.file, /^\.scratch\/demo\/issues\/02-/)

  const ticket = await readFile(join(workspace, applied.file), 'utf8')
  assert.match(ticket, /^\*\*Kind:\*\* bug$/m)
  assert.match(ticket, /^\*\*Regression of:\*\* 无$/m)
  assert.match(ticket, /^\*\*Discovery source:\*\* External Gitee issue gitee:acme\/widgets#42/m)
  assert.match(ticket, /^\*\*External:\*\* gitee:acme\/widgets#42 https:\/\/gitee\.com\/acme\/widgets\/issues\/42$/m)
  assert.match(ticket, /^## Import verdict$/m)
  assert.match(ticket, /^\*\*Verdict:\*\* yes$/m)
  assert.match(ticket, /^\*\*Reasoning:\*\* src\/task-tools\.ts:517/m)
  assert.match(ticket, /^- src\/task-tools\.ts:517$/m)
  assert.equal(ticket.includes('docs/bugs'), false)
  assert.equal(await readFile(originPath, 'utf8'), originBefore,
    'the originating done Task is never rewritten')

  const readiness = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readiness.isError, false, readiness.text)
  assert.equal(readiness.result.value.ready.includes(applied.task.id), false,
    'the imported draft bug ticket is not on the dispatchable frontier')
  const finalised = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: applied.task.id, state: 'pending',
  })
  assert.equal(finalised.isError, false, finalised.text)
  assert.equal(finalised.result.value.task.ready, true)
  const readinessAfter = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.ok(readinessAfter.result.value.ready.includes(applied.task.id),
    'the finalised imported bug ticket enters the dispatchable frontier')

  const again = await importOperations.apply({
    agent,
    feature: 'demo',
    issue: issueUrl,
    verdict: 'yes',
    reasoning: 'src/task-tools.ts:517 drops the save value before the persist call.',
    references: ['src/task-tools.ts:517'],
    approvalToken: previewed.approvalToken,
    confirmed: true,
  })
  assert.equal(again.outcome, 'already-imported')
  assert.equal(again.existingTicket.id, applied.task.id)
  assert.equal(requests.length, 2, 'the repeated import does not fetch or write again')

  const previewedNo = await importOperations.preview({
    agent,
    feature: 'demo',
    issue: 'https://gitee.com/acme/widgets/issues/43',
  })
  const wontfix = await importOperations.apply({
    agent,
    feature: 'demo',
    issue: 'https://gitee.com/acme/widgets/issues/43',
    verdict: 'no',
    reasoning: 'src/demo.ts:9 shows the reset is intentional for this fixture.',
    references: ['src/demo.ts:9'],
    approvalToken: previewedNo.approvalToken,
    confirmed: true,
  })
  assert.equal(wontfix.outcome, 'wontfix')
  assert.equal(wontfix.file, '.scratch/demo/wontfix/gitee-acme-widgets-43.md')
  const record = await readFile(join(workspace, wontfix.file), 'utf8')
  assert.match(record, /^\*\*External:\*\* gitee:acme\/widgets#43/m)
  assert.match(record, /^\*\*Status:\*\* wontfix$/m)
  assert.match(record, /^\*\*Reasoning:\*\* src\/demo\.ts:9/m)
  assert.equal(record.includes('**Kind:** bug'), false)
  assert.equal(requests.length, 4)

  const againNo = await importOperations.apply({
    agent,
    feature: 'demo',
    issue: 'https://gitee.com/acme/widgets/issues/43',
    verdict: 'no',
    reasoning: 'src/demo.ts:9 shows the reset is intentional for this fixture.',
    references: ['src/demo.ts:9'],
    approvalToken: previewedNo.approvalToken,
    confirmed: true,
  })
  assert.equal(againNo.outcome, 'already-wontfix')
  assert.equal(requests.length, 4, 'a repeated wontfix is a no-op')

  assert.deepEqual(requests.map(request => request.method), ['GET', 'GET', 'GET', 'GET'],
    'import only reads the external issue')
  const tickets = (await readdir(join(workspace, '.scratch', 'demo', 'issues')))
    .filter(name => name.endsWith('.md'))
  assert.equal(tickets.length, 2, 'exactly one imported ticket and the original ticket exist')
  const importedTickets = []
  for (const name of tickets) {
    const content = await readFile(join(workspace, '.scratch', 'demo', 'issues', name), 'utf8')
    if (content.includes('**External:**')) importedTickets.push(name)
  }
  assert.deepEqual(importedTickets, [applied.file.split('/').pop()])
})

test('an issue imported into another feature is reported instead of duplicated', async () => {
  const { workspace, agent } = await createBoundWorkspace('bug-import-cross')
  await writeTicket(workspace, 'other', '01-imported.md', `# 01: Imported elsewhere

**What to build:** Fix the imported issue.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Kind:** bug
**Regression of:** 无
**Discovery source:** External Gitee issue gitee:acme/widgets#42.
**External:** gitee:acme/widgets#42 https://gitee.com/acme/widgets/issues/42
`)

  const load = async (name) => await import(pathToFileURL(join(host.workspace, 'lib', name)).href)
  const { WorkspaceStore } = await load('workspace-store.js')
  const { createWorkspaceOperations } = await load('workspace-operations.js')
  const { createTaskOperations } = await load('task-operations.js')
  const { createExternalIssueImportOperations } = await load('external-issue-import-operations.js')
  const { createGitRunner } = await load('git-runner.js')

  const workspaceOperations = createWorkspaceOperations(ctx, new WorkspaceStore())
  const taskOperations = createTaskOperations(ctx, workspaceOperations)
  const importOperations = createExternalIssueImportOperations(ctx, {
    workspace: workspaceOperations,
    tasks: taskOperations,
    git: createGitRunner({ timeoutMs: 10_000, concurrency: 1 }),
    resolveToken: async () => {
      throw new Error('an already imported issue must not resolve a credential')
    },
    transport: async () => {
      throw new Error('an already imported issue must not be fetched')
    },
  })

  const result = await importOperations.preview({
    agent,
    feature: 'demo',
    issue: 'https://gitee.com/acme/widgets/issues/42',
  })
  assert.equal(result.status, 'already-imported')
  assert.equal(result.existingTicket.id, 'other/01')
  assert.equal(result.existingTicket.feature, 'other')
  assert.equal(result.existingTicket.external.number, '42')
})

test('bug_matches returns at most three experience entries and report_bug appends them without a new message', async () => {
  const { workspace, agent } = await createBoundWorkspace('bug-experience')
  await writeTicket(workspace, 'demo', '01-save-button.md', doneTicket)
  await writeTicket(
    workspace,
    'demo',
    '02-form-data.md',
    '# 02: Form data disappears on save\n\n**What to build:** Fix it.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n\n**Kind:** bug\n**Regression of:** demo/01\n',
  )

  const repair = await import(pathToFileURL(join(host.workspace, 'lib', 'repair-requests.js')).href)
  const store = new repair.RepairRequestStore()
  await store.run(async (state) => {
    for (const [index, suffix] of ['08', '09', '10', '11'].entries()) {
      const created = repair.requestRepair(state, {
        workspace,
        feature: 'demo',
        task: `demo/${suffix}`,
        kind: 'ticket',
        risk: 'routine',
        phenomenon: 'The save button lost its input after a fixture change.',
        suggestion: 'Re-check the save-button fixture.',
        cause: 'definition',
        files: ['src/save.ts'],
        actor: { role: 'portfolio-controller', sessionId: 'controller-session' },
        now: Date.parse(`2026-01-0${index + 1}T00:00:00.000Z`),
      })
      if (suffix === '11') created.request.convertedTo = '写范围补全'
    }
  })

  const base = {
    feature: 'demo',
    title: 'Save button loses input',
    phenomenon: 'The save button clears the form.',
    reproduction: '1) open the form 2) type a value 3) press Save',
    expected: 'The value is saved.',
    actual: 'The form clears.',
    regressionOf: 'demo/01',
    files: ['src/save.ts'],
  }
  const matches = await callTask(agent, { action: 'bug_matches', ...base })
  assert.equal(matches.isError, false, matches.text)
  assert.equal(matches.result.value.experience.length, 3, 'the Host output carries at most three entries')
  for (const entry of matches.result.value.experience) {
    assert.ok(entry.task.startsWith('demo/'), 'each entry carries its ticket/request id')
    assert.ok(entry.conclusion.length > 0, 'each entry carries a one-line conclusion')
  }
  assert.match(matches.result.value.experienceHint, /This ticket's files were touched before \(3 entries\):/u)
  assert.match(matches.text, /touched before \(3 entries\)/, 'the hint is appended to the existing message')

  const created = await callTask(agent, { action: 'report_bug', ...base })
  assert.equal(created.isError, false, created.text)
  assert.equal(created.result.value.experience.length, 3)
  assert.match(created.result.value.experienceHint, /fixed by "写范围补全"/u)
  assert.match(created.result.value.message, /touched before \(3 entries\)/)
  assert.match(created.result.value.message, /Created bug ticket demo\/03/, 'the ticket creation message is still intact')
})
