import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace, runGit } from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const CONTEXT_TOOL = 'superagent_context'
const TASK_TOOL = 'superagent_task'
const PACKET_TOOL = 'superagent_task_packet'
const WORKER_TOOL = 'superagent_worker'

let host
let ctx
let pluginModule
let LlmAdapter
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function newAgent(sessionId, cwd, meta = {}, agentOptions = {
  provider: 'deepseek-official',
  model: 'deepseek-flash',
}) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd, ...meta },
    agentOptions,
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

async function createBoundWorkspaceWithRepos(label, slots = ['repo-a'], agentOptions) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const repos = slots.map((slot, index) => ({
    slot,
    main: join(base, `${slot}-main`),
    branch: `feature/${label}-${index}`,
  }))
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos,
  })
  const agent = await newAgent(`${label}-main`, base, {}, agentOptions)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), repos, agent }
}

async function writeTicket(workspace, feature, fileName, content) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(
    path,
    content ?? `# ${fileName.replace(/\.md$/u, '')}\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n`,
    'utf8',
  )
  return path
}

async function createTaskWorktree(agent, feature, task, repos) {
  const result = await callTool(ctx, agent, TASK_TOOL, {
    action: 'create_worktree',
    feature,
    task,
    repos,
  })
  assert.equal(result.isError, false, result.text)
  return result.result.value
}

function contextRecord(overrides = {}) {
  return {
    id: 'ctx-blue-widget',
    date: '2026-12-15',
    author: 'user',
    origin: 'human-confirmed',
    status: 'confirmed',
    scope: [{ kind: 'repo', value: 'repo-a' }],
    statement: 'Use the blue widget for the header.',
    ...overrides,
  }
}

async function addContext(agent, overrides = {}) {
  const result = await callTool(ctx, agent, CONTEXT_TOOL, contextRecord(overrides))
  assert.equal(result.isError, false, result.text)
  return result
}

function packetArgs(overrides = {}) {
  return {
    feature: 'demo',
    task: 'demo/01',
    goal: 'Build the header widget.',
    acceptance: ['The header renders the blue widget.', 'The test command passes.'],
    nonGoals: ['Do not change unrelated components.'],
    readOnly: false,
    repos: [{
      repo: 'repo-a',
      writablePaths: ['src/widget.ts'],
      writableModules: ['widget'],
      testEnvironment: 'pnpm test',
      testEvidence: 'pnpm test passes',
    }],
    facts: [],
    permissions: {
      tools: ['read', 'write', 'bash'],
      skills: [],
      readBoundary: ['Read the assigned task worktree and Workspace docs.'],
      writeBoundary: ['Write only the listed paths in the assigned task worktree.'],
      whenToReportOrAsk: ['Ask the Domain Lead before widening the scope.'],
    },
    ...overrides,
  }
}

async function callPacket(agent, args) {
  return await callTool(ctx, agent, PACKET_TOOL, args)
}

async function readTask(agent, feature, task) {
  const result = await callTool(ctx, agent, TASK_TOOL, { action: 'list', feature })
  assert.equal(result.isError, false, result.text)
  const view = result.result.value.tasks.find(candidate => candidate.id === task)
  assert.ok(view, `task ${task} is listed`)
  return view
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

function markLegacyAgentSupersession(ledger, oldId, byId) {
  const marker = `<!-- superagent:context-record ${oldId} -->`
  const start = ledger.indexOf(marker)
  assert.notEqual(start, -1, `ledger contains ${oldId}`)
  const next = ledger.indexOf('<!-- superagent:context-record ', start + marker.length)
  const end = next === -1 ? ledger.length : next
  let section = ledger.slice(start, end)
  assert.match(section, /- \*\*Status\*\*: confirmed/)
  assert.match(section, /- \*\*Superseded by\*\*: \(none\)/)
  section = section
    .replace('- **Status**: confirmed', '- **Status**: superseded')
    .replace('- **Superseded by**: (none)', `- **Superseded by**: ${byId}`)
  return `${ledger.slice(0, start)}${section}${ledger.slice(end)}`
}

test('validates and builds a transient Task Packet with all five blocks from real resources', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-happy')
  const ticket = '# 01: Build widget\n\n**What to build:** Build the header widget.\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n'
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticket)
  const ticketBefore = await readFile(ticketPath, 'utf8')
  const requirementHeads = {}
  for (const slot of ['repo-a']) {
    requirementHeads[slot] = runGit(['rev-parse', 'HEAD'], join(workspace, slot)).trim()
  }
  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
  await addContext(agent, {
    id: 'ctx-blue-widget',
    statement: 'Use the blue widget for the header.',
  })
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')
  const branch = 'task/demo/01-build-widget'
  const beforeEntries = (await readdir(join(workspace, '.scratch', 'demo'))).sort()
  const agentsBefore = ctx.agents.list().map(entry => entry.id).sort()

  const validated = await callPacket(agent, packetArgs({
    facts: [{ id: 'ctx-blue-widget', excerpt: 'Use the blue widget' }],
    permissions: {
      ...packetArgs().permissions,
      modelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
    },
  }))
  assert.equal(validated.isError, false, validated.text)
  const value = validated.result.value

  assert.equal(value.workspace, workspace)
  assert.equal(value.feature, 'demo')
  assert.equal(value.taskId, 'demo/01')
  assert.equal(value.readOnly, false)
  assert.equal(value.cwd, taskRoot, 'a write Task executes at the task root')

  const { contract, resources, facts, permissions, delivery } = value.packet
  assert.deepEqual(contract, {
    id: 'demo/01',
    title: 'Build widget',
    goal: 'Build the header widget.',
    acceptance: ['The header renders the blue widget.', 'The test command passes.'],
    nonGoals: ['Do not change unrelated components.'],
  })
  assert.equal(resources.readOnly, false)
  assert.equal(resources.repos.length, 1)
  assert.deepEqual(resources.repos[0], {
    repo: 'repo-a',
    requirementWorktree: join(workspace, 'repo-a'),
    taskWorktree: join(taskRoot, 'repo-a'),
    branch,
    baseline: requirementHeads['repo-a'],
    writablePaths: ['src/widget.ts'],
    writableModules: ['widget'],
    testEnvironment: 'pnpm test',
    testEvidence: 'pnpm test passes',
  })
  assert.deepEqual(facts, [{
    id: 'ctx-blue-widget',
    path: join(workspace, '.scratch', 'demo', 'context', '01', 'facts.md'),
  }])
  assert.deepEqual(
    permissions.tools,
    ['read', 'write', 'bash', 'edit'],
    'the write Task Packet plan [read, write, bash] is normalized to include edit only',
  )
  assert.match(value.markdown, /^- Tools: read, write, bash, edit$/m,
    'the Worker-facing Task Packet markdown carries the normalized tool list')
  assert.deepEqual(permissions.skills, [])
  assert.deepEqual(permissions.readBoundary, ['Read the assigned task worktree and Workspace docs.'])
  assert.deepEqual(permissions.writeBoundary, ['Write only the listed paths in the assigned task worktree.'])
  assert.deepEqual(permissions.whenToReportOrAsk, ['Ask the Domain Lead before widening the scope.'])
  assert.deepEqual(permissions.modelRoute, { provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.equal(delivery.report.channel, 'final-assistant-message')
  assert.equal(delivery.report.format, 'json')
  assert.deepEqual(delivery.report.fields, ['status', 'artifacts', 'verification', 'unresolved', 'continuation', 'commits', 'needs'])
  assert.deepEqual(delivery.report.statuses, ['done', 'blocked', 'needs-decision', 'failed'])
  assert.ok(delivery.report.rules.some(rule => /verification/i.test(rule)))

  for (const heading of [
    '## Task contract',
    '## Assigned resources',
    '## Confirmed facts',
    '## Permissions and tools',
    '## Delivery contract',
  ]) {
    assert.ok(value.markdown.includes(heading), `Task Packet markdown includes ${heading}`)
  }
  assert.match(value.markdown, /demo\/01/)
  assert.match(value.markdown, /Build widget/)
  assert.match(value.markdown, /ctx-blue-widget/)
  assert.match(value.markdown, /task\/demo\/01-build-widget/)

  assert.deepEqual(
    ctx.agents.list().map(entry => entry.id).sort(),
    agentsBefore,
    'validating a Task Packet starts no Worker',
  )
  assert.equal((await readTask(agent, 'demo', 'demo/01')).execution, 'pending')
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore, 'validation leaves the ticket unchanged')
  assert.deepEqual(
    (await readdir(join(workspace, '.scratch', 'demo'))).sort(),
    [...beforeEntries, 'context'].sort(),
    'validation materializes the per-ticket context directory beside worktrees/',
  )

  const contextDirectory = join(workspace, '.scratch', 'demo', 'context', '01')
  assert.deepEqual(
    (await readdir(contextDirectory)).sort(),
    ['contracts.md', 'facts.md', 'spec.excerpt.md', 'ticket.md'],
  )
  assert.equal(await readFile(join(contextDirectory, 'ticket.md'), 'utf8'), ticketBefore)
  assert.match(await readFile(join(contextDirectory, 'facts.md'), 'utf8'), /Use the blue widget/)
  assert.match(await readFile(join(contextDirectory, 'contracts.md'), 'utf8'), /contract/i)
  assert.match(await readFile(join(contextDirectory, 'spec.excerpt.md'), 'utf8'), /No feature spec/i)
  for (const field of ['directory', 'ticket', 'specExcerpt', 'facts', 'contracts']) {
    assert.ok(value.context[field].startsWith(workspace), `context.${field} is absolute`)
  }
  assert.deepEqual(value.packet.context, value.context)
  assert.deepEqual(value.packet.resources.context, value.context)
  assert.ok(value.markdown.includes(value.context.ticket))
  assert.ok(value.markdown.includes(value.context.specExcerpt))
  assert.ok(value.markdown.includes(value.context.contracts))
  assert.equal(
    value.markdown.includes('Use the blue widget for the header.'),
    false,
    'the Task Packet references facts.md instead of copying fact text',
  )
})

test('old-template full pnpm check wording is resolved to the Host gate for the Worker', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-old-full-check')
  const ticketText = '# 01: Old template verification\n\n**What to build:** Keep the widget change.\n\n'
    + '**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n\n'
    + '- [ ] The widget renders.\n- [ ] pnpm check 通过。\n'
  const ticketPath = await writeTicket(workspace, 'demo', '01-old-template.md', ticketText)
  const ticketBefore = await readFile(ticketPath, 'utf8')
  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])

  const validated = await callPacket(agent, packetArgs({
    task: 'demo/01',
    acceptance: ['The widget renders.', 'pnpm check 通过。'],
    repos: [{
      repo: 'repo-a',
      writablePaths: ['src/widget.ts'],
      writableModules: ['widget'],
      testEnvironment: 'mise exec -- pnpm check',
      testEvidence: 'pnpm check passed before the change',
    }],
  }))
  assert.equal(validated.isError, false, validated.text)
  const value = validated.result.value
  assert.deepEqual(value.packet.contract.acceptance, ['The widget renders.', 'pnpm check 通过。'],
    'the old ticket acceptance wording is carried into the packet unchanged')
  const rules = value.packet.delivery.report.rules
  const override = rules.find(rule => /full-suite command/i.test(rule) && rule.includes('pnpm check'))
  assert.ok(override, 'the delivery contract explicitly resolves old-template full-suite wording')
  assert.match(override, /post-integration/i)
  assert.match(override, /build\/typecheck/i)
  assert.match(override, /not a command for you to run/i)
  assert.match(value.markdown, /Test environment note:/)
  assert.match(value.markdown, /post-integration verification/)
  assert.match(value.markdown, /mise exec -- pnpm check/)
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore,
    'resolving the old wording never edits the ticket acceptance text')
  assert.equal((await readTask(agent, 'demo', 'demo/01')).execution, 'pending')
})

test('a repo slot setup defaults testEnvironment and an explicit one wins', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-setup-default')
  await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**What to build:** Build it.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
  const configPath = join(workspace, '.scratch', 'verify-config.json')
  await writeFile(configPath, JSON.stringify({
    timing: 'each',
    repos: {
      'repo-a': {
        command: 'pnpm check',
        timeoutMs: 600000,
        setup: 'mise install\npnpm install',
      },
    },
  }), 'utf8')

  const defaulted = await callPacket(agent, packetArgs({
    repos: [{
      repo: 'repo-a',
      writablePaths: ['src/widget.ts'],
      writableModules: ['widget'],
      testEvidence: 'pnpm test passes',
    }],
  }))
  assert.equal(defaulted.isError, false, defaulted.text)
  const defaultEnv = defaulted.result.value.packet.resources.repos[0].testEnvironment
  assert.ok(defaultEnv.includes('mise install\npnpm install'), 'the confirmed setup text is carried verbatim')
  assert.match(defaultEnv, /this task worktree/i)
  assert.match(defaultEnv, /may deviate/i)
  assert.match(defaultEnv, /Report/u)
  assert.match(defaulted.result.value.markdown, /mise install/)
  assert.equal(defaulted.result.value.packet.resources.repos[0].testEvidence, 'pnpm test passes')

  const explicit = await callPacket(agent, packetArgs({
    repos: [{
      repo: 'repo-a',
      writablePaths: ['src/widget.ts'],
      writableModules: ['widget'],
      testEnvironment: 'node --test test/widget.test.mjs',
      testEvidence: 'pnpm test passes',
    }],
  }))
  assert.equal(explicit.isError, false, explicit.text)
  assert.equal(
    explicit.result.value.packet.resources.repos[0].testEnvironment,
    'node --test test/widget.test.mjs',
    'an explicit testEnvironment keeps priority over the setup default',
  )

  await rm(configPath)
  const noSetup = await callPacket(agent, packetArgs({
    repos: [{
      repo: 'repo-a',
      writablePaths: ['src/widget.ts'],
      writableModules: ['widget'],
      testEvidence: 'pnpm test passes',
    }],
  }))
  assert.equal(noSetup.isError, false, noSetup.text)
  assert.equal(
    noSetup.result.value.packet.resources.repos[0].testEnvironment,
    undefined,
    'without setup an omitted testEnvironment stays omitted',
  )
})

test('a multi-line setup testEnvironment round-trips through the Task Packet markdown', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-setup-roundtrip')
  await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**What to build:** Build it.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
  const configPath = join(workspace, '.scratch', 'verify-config.json')
  const writeSetup = async (setup) => {
    await writeFile(configPath, JSON.stringify({
      timing: 'each',
      repos: {
        'repo-a': {
          command: 'pnpm check',
          timeoutMs: 600000,
          setup,
        },
      },
    }), 'utf8')
  }

  await writeSetup('mise install\npnpm install')
  const validated = await callPacket(agent, packetArgs({
    repos: [{
      repo: 'repo-a',
      writablePaths: ['src/widget.ts'],
      writableModules: ['widget'],
      testEvidence: 'pnpm test passes',
    }],
  }))
  assert.equal(validated.isError, false, validated.text)
  const value = validated.result.value
  const validatedRepo = value.packet.resources.repos[0]
  const testEnvironment = validatedRepo.testEnvironment
  assert.equal(
    testEnvironment,
    'Environment setup convention (run it in this task worktree): mise install\n'
      + 'pnpm install\n'
      + 'You may deviate from this setup, but explain why in the Report. '
      + 'Run the repository\'s configured verification command (for example the package test/build '
      + 'scripts) and record the exact commands and results in the Report.',
    'the validated default carries the multi-line setup and the full deviation hint',
  )

  const parsed = pluginModule.parseTaskPacketMarkdown(value.markdown)
  assert.equal(parsed.taskId, 'demo/01')
  const parsedRepo = parsed.resources.repos[0]
  assert.ok(parsedRepo, 'the parsed markdown keeps the repository resource')
  assert.equal(
    parsedRepo.testEnvironment,
    testEnvironment,
    'validate → markdown → parseTaskPacketMarkdown keeps testEnvironment verbatim',
  )
  assert.equal(parsedRepo.testEvidence, 'pnpm test passes', 'the following Test evidence field is not lost')
  assert.deepEqual(parsedRepo.writablePaths, ['src/widget.ts'])
  assert.deepEqual(parsedRepo.writableModules, ['widget'])

  const lines = value.markdown.split('\n')
  const environmentIndex = lines.findIndex(line => line.startsWith('  - Test environment:'))
  assert.notEqual(environmentIndex, -1, 'the markdown has a Test environment field')
  const environmentLines = testEnvironment.split('\n')
  assert.deepEqual(
    lines.slice(environmentIndex, environmentIndex + environmentLines.length),
    [
      `  - Test environment: ${environmentLines[0]}`,
      ...environmentLines.slice(1).map(line => `    ${line}`),
    ],
    'continuation lines are indented to the list item content column',
  )
  assert.match(
    lines[environmentIndex + environmentLines.length] ?? '',
    /^  - Test environment note: /,
    'the note stays a separate field after the indented continuation lines',
  )
  assert.equal(
    lines[environmentIndex + environmentLines.length + 1],
    '  - Test evidence: pnpm test passes',
  )

  await writeSetup('mise install && pnpm install')
  const singleLine = await callPacket(agent, packetArgs({
    repos: [{
      repo: 'repo-a',
      writablePaths: ['src/widget.ts'],
      writableModules: ['widget'],
      testEvidence: 'pnpm test passes',
    }],
  }))
  assert.equal(singleLine.isError, false, singleLine.text)
  const singleValue = singleLine.result.value
  const singleEnvironment = singleValue.packet.resources.repos[0].testEnvironment
  assert.equal(
    singleEnvironment,
    'Environment setup convention (run it in this task worktree): mise install && pnpm install\n'
      + 'You may deviate from this setup, but explain why in the Report. '
      + 'Run the repository\'s configured verification command (for example the package test/build '
      + 'scripts) and record the exact commands and results in the Report.',
    'a single-line setup keeps the full hint',
  )
  const singleParsed = pluginModule.parseTaskPacketMarkdown(singleValue.markdown)
  assert.equal(singleParsed.resources.repos[0]?.testEnvironment, singleEnvironment)
  assert.equal(singleParsed.resources.repos[0]?.testEvidence, 'pnpm test passes')
  const singleLines = singleEnvironment.split('\n')
  assert.equal(singleLines.length, 2, 'a single-line setup still gets the one-line deviation hint')
  assert.ok(
    singleValue.markdown.includes(
      `  - Test environment: ${singleLines[0]}\n    ${singleLines[1]}\n  - Test environment note: `,
    ),
    'the hint continuation line is indented and the note stays a separate field',
  )
})

test('only confirmed human-origin context records can authorize Task Packet facts', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-facts')
  const ticketPath = await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**What to build:** Build it.\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  const ticketBefore = await readFile(ticketPath, 'utf8')
  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
  await addContext(agent, { id: 'ctx-confirmed', statement: 'Use the blue widget.' })
  await addContext(agent, {
    id: 'ctx-human-pending',
    status: 'pending',
    statement: 'Maybe use the green widget.',
  })
  await addContext(agent, {
    id: 'ctx-agent-inferred',
    origin: 'agent-inferred',
    status: 'pending',
    statement: 'An agent thinks the widget should be purple.',
  })
  await addContext(agent, {
    id: 'ctx-old',
    status: 'confirmed',
    statement: 'The widget is red.',
  })
  await addContext(agent, {
    id: 'ctx-superseded',
    status: 'confirmed',
    statement: 'The widget is yellow.',
  })
  await addContext(agent, {
    id: 'ctx-replacement',
    status: 'confirmed',
    statement: 'The widget is white.',
    supersedes: ['ctx-superseded'],
  })
  await addContext(agent, {
    id: 'ctx-agent-supersession',
    origin: 'agent-inferred',
    status: 'pending',
    statement: 'The widget might be orange instead.',
  })
  const ledgerPath = join(workspace, 'docs', 'notes', 'context.md')
  const ledgerBeforeLegacy = await readFile(ledgerPath, 'utf8')
  const legacyLedger = markLegacyAgentSupersession(ledgerBeforeLegacy, 'ctx-old', 'ctx-agent-supersession')
  assert.notEqual(legacyLedger, ledgerBeforeLegacy)
  assert.match(legacyLedger, /ctx-old[\s\S]*Status\*\*: superseded[\s\S]*Superseded by\*\*: ctx-agent-supersession/)
  assert.match(legacyLedger, /ctx-superseded[\s\S]*Status\*\*: superseded[\s\S]*Superseded by\*\*: ctx-replacement/)
  await writeFile(ledgerPath, legacyLedger, 'utf8')

  const rejected = [
    ['ctx-human-pending', /pending/],
    ['ctx-agent-inferred', /agent-inferred/],
    ['ctx-superseded', /superseded/],
    ['ctx-agent-supersession', /agent-inferred|pending/],
  ]
  for (const [id, pattern] of rejected) {
    const result = await callPacket(agent, packetArgs({ facts: [{ id }] }))
    assert.equal(result.isError, true, `${id} must not be authoritative`)
    assert.match(result.text, /not an authoritative Task Packet fact|cannot be an authoritative/i)
    assert.match(result.text, pattern)
    assert.match(result.text, /human-confirmed.*confirmed|Only human-confirmed/i)
  }

  const missing = await callPacket(agent, packetArgs({ facts: [{ id: 'ctx-missing' }] }))
  assert.equal(missing.isError, true)
  assert.match(missing.text, /does not exist in docs\/notes\/context\.md/)

  const invalid = await callPacket(agent, packetArgs({ facts: [{ id: 'Not Valid!' }] }))
  assert.equal(invalid.isError, true)
  assert.match(invalid.text, /Invalid context record reference|ids must match/)

  const badExcerpt = await callPacket(agent, packetArgs({
    facts: [{ id: 'ctx-confirmed', excerpt: 'Use the green widget.' }],
  }))
  assert.equal(badExcerpt.isError, true)
  assert.match(badExcerpt.text, /excerpt.*does not match/i)

  const accepted = await callPacket(agent, packetArgs({
    facts: [{ id: 'ctx-confirmed', excerpt: 'Use the blue widget.' }],
  }))
  assert.equal(accepted.isError, false, accepted.text)
  assert.deepEqual(accepted.result.value.packet.facts, [{
    id: 'ctx-confirmed',
    path: join(workspace, '.scratch', 'demo', 'context', '01', 'facts.md'),
  }])
  const acceptedFacts = await readFile(join(workspace, '.scratch', 'demo', 'context', '01', 'facts.md'), 'utf8')
  assert.match(acceptedFacts, /Use the blue widget\./)
  assert.equal(acceptedFacts.includes('The widget is red.'), false, 'only cited confirmed facts are materialized')
  assert.equal(acceptedFacts.includes('The widget is white.'), false, 'uncited confirmed facts stay out')

  // A legacy agent-inferred pending supersession is not authoritative: the
  // human-confirmed decision stays active and the agent record stays rejected.
  const legacyHuman = await callPacket(agent, packetArgs({
    facts: [{ id: 'ctx-old' }],
  }))
  assert.equal(legacyHuman.isError, false, legacyHuman.text)
  assert.deepEqual(legacyHuman.result.value.packet.facts, [{
    id: 'ctx-old',
    path: join(workspace, '.scratch', 'demo', 'context', '01', 'facts.md'),
  }])
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore, 'rejected and accepted validation leave the ticket unchanged')
  assert.equal((await readTask(agent, 'demo', 'demo/01')).execution, 'pending')
})

test('a missing context ledger rejects fact references with an explanation', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-no-ledger')
  await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  const result = await callPacket(agent, packetArgs({
    readOnly: true,
    repos: [],
    facts: [{ id: 'ctx-missing' }],
  }))
  assert.equal(result.isError, true)
  assert.match(result.text, /has no docs\/notes\/context\.md ledger/i)
  assert.equal((await readTask(agent, 'demo', 'demo/01')).execution, 'pending')
})

test('missing Task worktrees or repositories reject without creating resources or changing Task state', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-missing', ['repo-a', 'repo-b'])
  const ticketPath = await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**What to build:** Build it.\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  const ticketBefore = await readFile(ticketPath, 'utf8')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')

  const noWorktree = await callPacket(agent, packetArgs())
  assert.equal(noWorktree.isError, true)
  assert.match(noWorktree.text, /Task worktree for repository "repo-a" is not created and ready/i)
  assert.match(noWorktree.text, /does not create or expand resources/i)
  assert.equal(await pathExists(taskRoot), false, 'validation does not create the Task root')
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore)
  assert.equal((await readTask(agent, 'demo', 'demo/01')).execution, 'pending')

  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
  assert.equal(await pathExists(join(taskRoot, 'repo-b')), false)
  const accepted = await callPacket(agent, packetArgs())
  assert.equal(accepted.isError, false, accepted.text)
  assert.deepEqual(accepted.result.value.packet.resources.repos.map(repo => repo.repo), ['repo-a'])
  assert.equal(await pathExists(join(taskRoot, 'repo-b')), false, 'validation does not expand assigned repositories')

  const missingFromTable = await callPacket(agent, packetArgs({
    repos: [{
      repo: 'repo-z',
      writablePaths: ['src/widget.ts'],
      writableModules: [],
      testEnvironment: 'pnpm test',
    }],
  }))
  assert.equal(missingFromTable.isError, true)
  assert.match(missingFromTable.text, /not listed in the Workspace repository table/i)
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore)

  await rm(join(workspace, 'repo-b'), { recursive: true, force: true })
  const missingRequirement = await callPacket(agent, packetArgs({
    repos: [{
      repo: 'repo-b',
      writablePaths: ['src/widget.ts'],
      writableModules: [],
      testEnvironment: 'pnpm test',
    }],
  }))
  assert.equal(missingRequirement.isError, true)
  assert.match(missingRequirement.text, /Requirement worktree for repository "repo-b" is missing|not a Git worktree/i)
  assert.equal(await pathExists(join(taskRoot, 'repo-b')), false)
  assert.equal((await readTask(agent, 'demo', 'demo/01')).execution, 'pending')
})

test('validates allowed write paths, test evidence, and resource completeness', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-resources')
  const ticketPath = await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  const ticketBefore = await readFile(ticketPath, 'utf8')
  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])

  const noWritable = await callPacket(agent, packetArgs({
    repos: [{
      repo: 'repo-a',
      writablePaths: [],
      writableModules: [],
      testEnvironment: 'pnpm test',
    }],
  }))
  assert.equal(noWritable.isError, true)
  assert.match(noWritable.text, /must list at least one allowed writable path or module/i)

  const absolute = await callPacket(agent, packetArgs({
    repos: [{
      repo: 'repo-a',
      writablePaths: ['/tmp/widget.ts'],
      writableModules: [],
      testEnvironment: 'pnpm test',
    }],
  }))
  assert.equal(absolute.isError, true)
  assert.match(absolute.text, /must be relative to the repository worktree/i)

  const escape = await callPacket(agent, packetArgs({
    repos: [{
      repo: 'repo-a',
      writablePaths: ['../widget.ts'],
      writableModules: [],
      testEnvironment: 'pnpm test',
    }],
  }))
  assert.equal(escape.isError, true)
  assert.match(escape.text, /must not escape the repository worktree/i)

  const noTestEvidence = await callPacket(agent, packetArgs({
    repos: [{
      repo: 'repo-a',
      writablePaths: ['src/widget.ts'],
      writableModules: [],
    }],
  }))
  assert.equal(noTestEvidence.isError, true)
  assert.match(noTestEvidence.text, /must provide a test environment or test evidence/i)

  const duplicate = await callPacket(agent, packetArgs({
    repos: [
      {
        repo: 'repo-a',
        writablePaths: ['src/widget.ts'],
        writableModules: [],
        testEnvironment: 'pnpm test',
      },
      {
        repo: 'repo-a',
        writablePaths: ['src/other.ts'],
        writableModules: [],
        testEnvironment: 'pnpm test',
      },
    ],
  }))
  assert.equal(duplicate.isError, true)
  assert.match(duplicate.text, /listed more than once/i)
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore)
})

test('read-only Tasks run at the Workspace root without task worktrees or writable paths', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-read-only')
  const ticketPath = await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  const ticketBefore = await readFile(ticketPath, 'utf8')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')

  const emptyReadOnly = await callPacket(agent, packetArgs({ readOnly: true, repos: [] }))
  assert.equal(emptyReadOnly.isError, false, emptyReadOnly.text)
  assert.equal(emptyReadOnly.result.value.readOnly, true)
  assert.equal(emptyReadOnly.result.value.cwd, workspace)
  assert.deepEqual(emptyReadOnly.result.value.packet.resources.repos, [])
  assert.equal(await pathExists(taskRoot), false)

  const repoReadOnly = await callPacket(agent, packetArgs({
    readOnly: true,
    repos: [{ repo: 'repo-a' }],
  }))
  assert.equal(repoReadOnly.isError, false, repoReadOnly.text)
  const resource = repoReadOnly.result.value.packet.resources.repos[0]
  assert.equal(resource.repo, 'repo-a')
  assert.equal(resource.requirementWorktree, join(workspace, 'repo-a'))
  assert.equal('taskWorktree' in resource, false)
  assert.equal('branch' in resource, false)
  assert.equal('baseline' in resource, false)
  assert.deepEqual(resource.writablePaths, [])
  assert.deepEqual(resource.writableModules, [])
  assert.equal(await pathExists(taskRoot), false)

  const writableReadOnly = await callPacket(agent, packetArgs({
    readOnly: true,
    repos: [{ repo: 'repo-a', writablePaths: ['src/widget.ts'] }],
  }))
  assert.equal(writableReadOnly.isError, true)
  assert.match(writableReadOnly.text, /read-only Task Packet cannot assign writable paths or modules/i)

  const noWriteRepo = await callPacket(agent, packetArgs({ readOnly: false, repos: [] }))
  assert.equal(noWriteRepo.isError, true)
  assert.match(noWriteRepo.text, /must assign at least one write repository, or be explicitly marked readOnly/i)

  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore)
  assert.equal((await readTask(agent, 'demo', 'demo/01')).execution, 'pending')
})

test('rejects a Task worktree that is not on the Task branch', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-branch')
  const ticketPath = await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  const ticketBefore = await readFile(ticketPath, 'utf8')
  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
  const taskWorktree = join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget', 'repo-a')
  runGit(['checkout', '-q', '-b', 'wrong-branch'], taskWorktree)

  const rejected = await callPacket(agent, packetArgs())
  assert.equal(rejected.isError, true)
  assert.match(rejected.text, /checked out on refs\/heads\/wrong-branch|not task\/demo\/01-build-widget/i)
  assert.equal(await pathExists(taskWorktree), true, 'the foreign worktree is preserved')
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore)
  assert.equal((await readTask(agent, 'demo', 'demo/01')).execution, 'pending')
})

test('rejects invalid contract, task id, permission, model route, and tool list input', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-invalid')
  await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  const base = packetArgs({ readOnly: true, repos: [] })

  const noAcceptance = await callPacket(agent, { ...base, acceptance: [] })
  assert.equal(noAcceptance.isError, true)
  assert.match(noAcceptance.text, /acceptance must contain at least one acceptance criterion/i)

  const noNonGoals = await callPacket(agent, { ...base, nonGoals: [] })
  assert.equal(noNonGoals.isError, true)
  assert.match(noNonGoals.text, /nonGoals must state at least one non-goal/i)

  const emptyGoal = await callPacket(agent, { ...base, goal: '  ' })
  assert.equal(emptyGoal.isError, true)
  assert.match(emptyGoal.text, /goal must be a non-empty string/i)

  const badTask = await callPacket(agent, { ...base, task: 'demo/99' })
  assert.equal(badTask.isError, true)
  assert.match(badTask.text, /not found|Task .* was not found/i)

  const badTaskId = await callPacket(agent, { ...base, task: 'not-a-task-id' })
  assert.equal(badTaskId.isError, true)
  assert.match(badTaskId.text, /Task id must be/i)

  const noTools = await callPacket(agent, {
    ...base,
    permissions: { ...base.permissions, tools: [] },
  })
  assert.equal(noTools.isError, true)
  assert.match(noTools.text, /tools must list at least one permitted tool/i)

  const pluginTool = await callPacket(agent, {
    ...base,
    permissions: { ...base.permissions, tools: ['read', 'superagent_task'] },
  })
  assert.equal(pluginTool.isError, true)
  assert.match(pluginTool.text, /plugin tool "superagent_task"/i)

  const noSkills = await callPacket(agent, {
    ...base,
    permissions: { tools: ['read'], readBoundary: ['x'], writeBoundary: ['x'], whenToReportOrAsk: ['x'] },
  })
  assert.equal(noSkills.isError, true)

  const noBoundary = await callPacket(agent, {
    ...base,
    permissions: { ...base.permissions, readBoundary: [] },
  })
  assert.equal(noBoundary.isError, true)
  assert.match(noBoundary.text, /readBoundary must describe the read boundary/i)

  const partialRoute = await callPacket(agent, {
    ...base,
    permissions: {
      ...base.permissions,
      modelRoute: { provider: 'deepseek-official' },
    },
  })
  assert.equal(partialRoute.isError, true)
  assert.match(partialRoute.text, /provider and model|missing required property "permissions\.modelRoute\.model"/i)
})

test('only the bound Domain Lead can validate a Task Packet; Workers and other Sessions are rejected', async () => {
  const { workspace, agent: mainAgent } = await createBoundWorkspaceWithRepos('packet-auth')
  const ticketPath = await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  const ticketBefore = await readFile(ticketPath, 'utf8')
  await createTaskWorktree(mainAgent, 'demo', 'demo/01', ['repo-a'])
  const worker = await newAgent('packet-worker', workspace, { origin: 'subagent' })
  const other = await newAgent('packet-other', workspace)

  for (const actor of [worker, other]) {
    const rejected = await callPacket(actor, packetArgs())
    assert.equal(rejected.isError, true)
    assert.match(rejected.text, /Worker|subagent|ordinary unbound Session|Domain Lead/i)
  }
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore)
  assert.equal((await readTask(mainAgent, 'demo', 'demo/01')).execution, 'pending')

  const agentsBefore = ctx.agents.list().map(entry => entry.id).sort()
  const accepted = await callPacket(mainAgent, packetArgs())
  assert.equal(accepted.isError, false, accepted.text)
  assert.deepEqual(ctx.agents.list().map(entry => entry.id).sort(), agentsBefore, 'no Worker is started')
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore)
  assert.equal((await readTask(mainAgent, 'demo', 'demo/01')).execution, 'pending')
})

test('the exported Task Packet operation can be reused directly with real Host services', async () => {
  const base = await freshDir('packet-export')
  const workspacePath = join(base, 'workspace')
  const repos = [{
    slot: 'repo-a',
    main: join(base, 'repo-a-main'),
    branch: 'feature/export-0',
  }]
  await createWorkbenchWorkspace(workspacePath, { title: 'Export workbench', repos })
  const workspaceRoot = await realpath(workspacePath)
  const load = async name => await import(pathToFileURL(join(host.workspace, 'lib', name)).href)
  const [
    { WorkspaceStore },
    { createWorkspaceOperations },
    { createTaskOperations },
    { createTaskWorktreeOperations },
    { createGitRunner },
  ] = await Promise.all([
    load('workspace-store.js'),
    load('workspace-operations.js'),
    load('task-operations.js'),
    load('task-worktree-operations.js'),
    load('git-runner.js'),
  ])
  const store = new WorkspaceStore()
  const workspaceOperations = createWorkspaceOperations(ctx, store)
  const agent = await newAgent('packet-export-main', base)
  const entered = await workspaceOperations.enter({ path: workspacePath, agent })
  assert.equal(entered.workspace.root, workspaceRoot)
  await writeTicket(
    workspaceRoot,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  const git = createGitRunner({ timeoutMs: 120_000, concurrency: 4 })
  const taskOperations = createTaskOperations(ctx, workspaceOperations)
  const worktreeOperations = createTaskWorktreeOperations({
    workspace: workspaceOperations,
    tasks: taskOperations,
    git,
  })
  const created = await worktreeOperations.create({
    agent,
    feature: 'demo',
    task: 'demo/01',
    repos: ['repo-a'],
  })
  assert.equal(created.taskId, 'demo/01')
  const packetOperations = pluginModule.createTaskPacketOperations({
    workspace: workspaceOperations,
    tasks: taskOperations,
    worktrees: worktreeOperations,
  })
  const result = await packetOperations.validate({ agent, ...packetArgs() })
  assert.equal(result.taskId, 'demo/01')
  assert.equal(result.cwd, join(workspaceRoot, '.scratch', 'demo', 'worktrees', '01-build-widget'))
  assert.equal(result.packet.resources.repos[0].branch, 'task/demo/01-build-widget')
  assert.match(result.markdown, /## Task contract/)
  assert.match(result.markdown, /## Delivery contract/)
  assert.equal((await taskOperations.read({ agent, feature: 'demo', task: 'demo/01' })).task.execution, 'pending')
})

const regressionDoneTicket = `# 01: Build save button

**What to build:** Build the save button.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** done
**Worker:** none
**Reports:** 1:done

## Executions

<!-- Execution reports append below this line. -->
`

const regressionBugTicket = `# 02: Save button loses input

**What to build:** Fix the reported bug: Save button loses input

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** pending

**Kind:** bug
**Regression of:** demo/01

## Bug report

**Phenomenon:** The save button clears the form.
**Reproduction:** 1) open the form 2) type a value 3) press Save
**Expected:** The value is saved.
**Actual:** The form clears.
**Originating Task:** demo/01
`

test('a Kind: bug Task Packet carries the diagnosis protocol and evidence requirements while an ordinary packet stays unchanged', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-bug-regression')
  const donePath = await writeTicket(workspace, 'demo', '01-save-button.md', regressionDoneTicket)
  const doneBefore = await readFile(donePath, 'utf8')
  const bugPath = await writeTicket(workspace, 'demo', '02-save-button.md', regressionBugTicket)
  const bugBefore = await readFile(bugPath, 'utf8')
  const ordinaryPath = await writeTicket(
    workspace,
    'demo',
    '03-ordinary.md',
    '# 03: Ordinary task\n\n**What to build:** Keep the normal path unchanged.\n\n'
      + '**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  const ordinaryBefore = await readFile(ordinaryPath, 'utf8')
  await createTaskWorktree(agent, 'demo', 'demo/02', ['repo-a'])
  await createTaskWorktree(agent, 'demo', 'demo/03', ['repo-a'])

  const ordinary = await callPacket(agent, packetArgs({
    task: 'demo/03',
    goal: 'Keep the ordinary Task behavior unchanged.',
  }))
  assert.equal(ordinary.isError, false, ordinary.text)
  assert.equal(ordinary.result.value.taskId, 'demo/03')
  assert.equal(ordinary.result.value.packet.regression, undefined,
    'an ordinary Task Packet carries no bug diagnosis or regression plan')
  assert.equal(ordinary.result.value.markdown.includes('## Bug diagnosis and regression'), false)
  assert.equal(
    ordinary.result.value.packet.delivery.report.rules.some(rule => /reproduction:|post-fix:/.test(rule)),
    false,
    'ordinary Task delivery rules are unchanged',
  )

  const bug = await callPacket(agent, packetArgs({
    task: 'demo/02',
    goal: 'Fix the reported save button bug.',
    acceptance: ['The saved value survives the save.', 'The regression evidence is recorded.'],
  }))
  assert.equal(bug.isError, false, bug.text)
  const value = bug.result.value
  assert.equal(value.taskId, 'demo/02')
  const regression = value.packet.regression
  assert.ok(regression, 'a Kind: bug Task Packet carries the regression plan')
  assert.match(regression.protocolReference, /workspace-report-bug/)
  assert.match(regression.protocolReference, /diagnosis/)
  assert.equal(regression.protocolSteps.length, 5)
  assert.match(regression.protocolSteps.join('\n'), /Reproduce/)
  assert.match(regression.protocolSteps.join('\n'), /Locate layer/)
  assert.match(regression.protocolSteps.join('\n'), /Root-cause hypothesis/)
  assert.match(regression.protocolSteps.join('\n'), /Minimal verification/)
  assert.match(regression.protocolSteps.join('\n'), /Fix scope/)
  assert.equal(regression.phenomenon, 'The save button clears the form.')
  assert.equal(regression.reproduction, '1) open the form 2) type a value 3) press Save')
  assert.equal(regression.expected, 'The value is saved.')
  assert.equal(regression.actual, 'The form clears.')
  assert.match(regression.requirements.reproductionEvidence, /reproduction:/)
  assert.match(regression.requirements.postFixResult, /post-fix:/)
  assert.doesNotMatch(regression.requirements.reproductionEvidence, /post-fix:/)
  assert.doesNotMatch(regression.requirements.postFixResult, /reproduction:/)

  for (const text of [
    '## Bug diagnosis and regression',
    'Diagnosis protocol: assets/skills/workspace-report-bug.md#embedded-diagnosis-protocol',
    'Protocol steps:',
    'Reproduce:',
    'Reported phenomenon: The save button clears the form.',
    'Reported reproduction: 1) open the form 2) type a value 3) press Save',
    'Expected: The value is saved.',
    'Actual: The form clears.',
    'Required regression evidence in the done Report:',
    'Reproduction evidence:',
    'Post-fix result:',
    'reproduction:',
    'post-fix:',
  ]) {
    assert.ok(value.markdown.includes(text), `bug Task Packet markdown includes ${text}`)
  }
  const rules = value.packet.delivery.report.rules
  assert.ok(rules.some(rule => /reproduction:/.test(rule)))
  assert.ok(rules.some(rule => /post-fix:/.test(rule)))
  assert.ok(rules.some(rule => /unresolved/.test(rule)))
  assert.deepEqual(value.packet.delivery.report.fields,
    ['status', 'artifacts', 'verification', 'unresolved', 'continuation', 'commits', 'needs'])
  assert.deepEqual(value.packet.delivery.report.statuses,
    ['done', 'blocked', 'needs-decision', 'failed'])

  assert.equal(await readFile(bugPath, 'utf8'), bugBefore, 'validating the bug Task Packet leaves the ticket unchanged')
  assert.equal(await readFile(donePath, 'utf8'), doneBefore, 'the original done Task is untouched')
  assert.equal(await readFile(ordinaryPath, 'utf8'), ordinaryBefore)
  assert.equal((await readTask(agent, 'demo', 'demo/02')).execution, 'pending')
  assert.equal((await readTask(agent, 'demo', 'demo/01')).execution, 'done')
})

test('materializes a per-ticket context subset for write and read-only Tasks, refreshes it without duplicates, and cleanup leaves it intact', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-context')
  const ticketText = [
    '# 01: Build header widget',
    '',
    '**What to build:** Build the header widget with a blue theme.',
    '',
    '- [ ] The header renders the widget.',
    '- [ ] The widget test passes.',
    '',
    '**Blocked by:** None',
    '',
    '**Status:** ready-for-agent',
    '',
    '**Execution:** pending',
    '',
  ].join('\n')
  await writeTicket(workspace, 'demo', '01-build-widget.md', ticketText)
  await writeFile(join(workspace, '.scratch', 'demo', 'spec.md'), [
    '# Demo feature spec',
    '',
    '## Header widget',
    '',
    'The header widget is blue and lives above the page.',
    '',
    '## Billing',
    '',
    'Billing invoices are emailed monthly and are unrelated to the widget.',
    '',
  ].join('\n'), 'utf8')
  const workspaceIndex = join(workspace, 'WORKSPACE.md')
  const tableLines = (await readFile(workspaceIndex, 'utf8')).split('\n').map((line) => {
    if (line.trim() === '| Worktree | 真实仓库 | 分支 | 目录 |') {
      return line.replace('| 目录 |', '| 目录 | 契约 tag |')
    }
    if (line.trim() === '| --- | --- | --- | --- |') {
      return '| --- | --- | --- | --- | --- |'
    }
    if (line.startsWith('| `repo-a` |')) {
      return `${line.trimEnd().slice(0, -1).trimEnd()} | \`v1.3.0\` |`
    }
    return line
  })
  await writeFile(workspaceIndex, tableLines.join('\n'), 'utf8')

  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
  await addContext(agent, { id: 'ctx-header-widget', statement: 'The header widget is blue.' })
  await addContext(agent, { id: 'ctx-billing-rule', statement: 'Billing invoices are sent monthly.' })
  await addContext(agent, {
    id: 'ctx-pending-widget',
    status: 'pending',
    statement: 'Maybe the widget should be green.',
  })

  const args = packetArgs({
    goal: 'Build the header widget.',
    acceptance: ['The header renders the widget.', 'The widget test passes.'],
    facts: [{ id: 'ctx-header-widget' }],
  })
  const validated = await callPacket(agent, args)
  assert.equal(validated.isError, false, validated.text)
  const value = validated.result.value
  const contextDirectory = join(workspace, '.scratch', 'demo', 'context', '01')
  const files = {
    ticket: join(contextDirectory, 'ticket.md'),
    specExcerpt: join(contextDirectory, 'spec.excerpt.md'),
    facts: join(contextDirectory, 'facts.md'),
    contracts: join(contextDirectory, 'contracts.md'),
  }
  assert.equal(value.context.directory, contextDirectory)
  for (const [key, path] of Object.entries(files)) {
    assert.equal(value.context[key], path)
    assert.equal(await pathExists(path), true, `${key} exists`)
    assert.equal(path.startsWith(workspace), true, `${key} is absolute`)
  }
  assert.deepEqual(value.packet.context, value.context)
  assert.deepEqual(value.packet.resources.context, value.context)
  assert.deepEqual(value.packet.facts, [{ id: 'ctx-header-widget', path: files.facts }])
  assert.deepEqual(
    (await readdir(contextDirectory)).sort(),
    ['contracts.md', 'facts.md', 'spec.excerpt.md', 'ticket.md'],
  )
  assert.equal(await readFile(files.ticket, 'utf8'), ticketText)
  const excerpt = await readFile(files.specExcerpt, 'utf8')
  assert.match(excerpt, /The header widget is blue and lives above the page\./)
  assert.equal(excerpt.includes('Billing invoices are emailed monthly'), false)
  const factsText = await readFile(files.facts, 'utf8')
  assert.match(factsText, /ctx-header-widget/)
  assert.match(factsText, /The header widget is blue\./)
  assert.equal(factsText.includes('ctx-billing-rule'), false)
  assert.equal(factsText.includes('Maybe the widget should be green.'), false)
  const contractsText = await readFile(files.contracts, 'utf8')
  assert.match(contractsText, /v1\.3\.0/)
  assert.match(contractsText, /repo-a/)
  for (const path of Object.values(files)) {
    assert.ok(value.markdown.includes(path), `Task Packet markdown references ${path}`)
  }
  assert.equal(value.markdown.includes('The header widget is blue.'), false,
    'the Task Packet references facts.md instead of copying fact text')
  assert.equal(value.markdown.includes('The header widget is blue and lives above the page.'), false,
    'the Task Packet references spec.excerpt.md instead of copying spec text')
  assert.equal(
    (await readdir(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget'))).sort().join(','),
    'repo-a',
    'the context directory is a sibling of the task root, never inside it',
  )

  const beforeRefresh = {}
  for (const [key, path] of Object.entries(files)) beforeRefresh[key] = await readFile(path, 'utf8')
  const repeated = await callPacket(agent, args)
  assert.equal(repeated.isError, false, repeated.text)
  for (const [key, path] of Object.entries(files)) {
    assert.equal(await readFile(path, 'utf8'), beforeRefresh[key], `${key} is refreshed identically`)
  }
  assert.equal((await readFile(files.facts, 'utf8')).split('ctx-header-widget').length - 1, 1,
    'a repeated validation does not append duplicate fact content')
  assert.equal(await readFile(files.ticket, 'utf8'), ticketText)

  await writeTicket(
    workspace,
    'demo',
    '02-audit-widget.md',
    '# 02: Audit widget\n\n**What to build:** Audit the widget documentation.\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  const readOnly = await callPacket(agent, packetArgs({
    task: 'demo/02',
    goal: 'Audit the widget documentation.',
    acceptance: ['The audit is recorded.'],
    readOnly: true,
    repos: [],
    facts: [],
  }))
  assert.equal(readOnly.isError, false, readOnly.text)
  const readOnlyDirectory = join(workspace, '.scratch', 'demo', 'context', '02')
  assert.deepEqual(
    (await readdir(readOnlyDirectory)).sort(),
    ['contracts.md', 'facts.md', 'spec.excerpt.md', 'ticket.md'],
  )
  assert.equal(readOnly.result.value.cwd, workspace)
  assert.equal(readOnly.result.value.readOnly, true)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '02-audit-widget')), false,
    'a read-only Task gets the context directory but no worktree')

  for (const [state, worker] of [['running', 'worker-context'], ['review', undefined], ['done', undefined]]) {
    const updated = await callTool(ctx, agent, TASK_TOOL, {
      action: 'set_execution',
      feature: 'demo',
      task: 'demo/01',
      state,
      ...(worker === undefined ? {} : { worker }),
    })
    assert.equal(updated.isError, false, updated.text)
  }
  const cleaned = await callTool(ctx, agent, TASK_TOOL, {
    action: 'cleanup_worktree',
    feature: 'demo',
    task: 'demo/01',
  })
  assert.equal(cleaned.isError, false, cleaned.text)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), false)
  assert.equal(await pathExists(contextDirectory), true, 'cleanup removes only the task worktrees')
  assert.deepEqual(
    (await readdir(contextDirectory)).sort(),
    ['contracts.md', 'facts.md', 'spec.excerpt.md', 'ticket.md'],
    'the context subset survives integration cleanup',
  )
  assert.equal(await readFile(files.facts, 'utf8'), factsText)
})

test('a context path that cannot be materialized fails validation with a clear reason', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-context-blocked')
  await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  await mkdir(join(workspace, '.scratch', 'demo', 'context'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'demo', 'context', '01'), 'occupied', 'utf8')

  const result = await callPacket(agent, packetArgs({ readOnly: true, repos: [] }))
  assert.equal(result.isError, true)
  assert.match(result.text, /context/i)
  assert.match(result.text, /could not be (?:created|written)|missing|unavailable/i)
  assert.equal((await readTask(agent, 'demo', 'demo/01')).execution, 'pending')
})

test('Task Packet normalization adds edit only to write Tasks that already grant write or bash', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('packet-normalize')
  await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
  )
  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
  const permissionsWith = tools => ({ ...packetArgs().permissions, tools })
  const packetWithTools = async (tools, overrides = {}) => {
    const validated = await callPacket(agent, packetArgs({
      ...overrides,
      permissions: permissionsWith(tools),
    }))
    assert.equal(validated.isError, false, validated.text)
    return validated.result.value
  }

  const writeAndBash = await packetWithTools(['read', 'write', 'bash'])
  assert.deepEqual(writeAndBash.packet.permissions.tools, ['read', 'write', 'bash', 'edit'],
    'the submitted [read, write, bash] plan gains edit and no other tool')
  assert.match(writeAndBash.markdown, /^- Tools: read, write, bash, edit$/m)

  const writeOnly = await packetWithTools(['read', 'write'])
  assert.deepEqual(writeOnly.packet.permissions.tools, ['read', 'write', 'edit'],
    'write alone is a file-write capability and gains only edit')

  const bashOnly = await packetWithTools(['read', 'bash'])
  assert.deepEqual(bashOnly.packet.permissions.tools, ['read', 'bash', 'edit'],
    'bash alone is a file-write capability and gains only edit')

  const alreadyAssigned = await packetWithTools(['read', 'write', 'edit', 'glob'])
  assert.deepEqual(alreadyAssigned.packet.permissions.tools, ['read', 'write', 'edit', 'glob'],
    'an already assigned edit is neither duplicated nor moved')

  const noWriteCapability = await packetWithTools(['read', 'glob', 'grep'])
  assert.deepEqual(noWriteCapability.packet.permissions.tools, ['read', 'glob', 'grep'],
    'a non-read-only plan with no file-write tool is not widened')

  const readOnly = await packetWithTools(['read', 'glob', 'grep'], { readOnly: true, repos: [] })
  assert.deepEqual(readOnly.packet.permissions.tools, ['read', 'glob', 'grep'],
    'a read-only Task Packet never gains edit or bash')
  assert.match(readOnly.markdown, /^- Tools: read, glob, grep$/m,
    'the read-only Task Packet markdown offers exactly the submitted read-only tools')
})

function taskPacketRequestText(options) {
  return (options.messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
}

function isTaskPacketWorkerRequest(options) {
  return /# Task Packet \S+ — /u.test(taskPacketRequestText(options))
}

async function* emitTaskPacketText(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* emitTaskPacketToolCall(name, value, id = 'tool-call') {
  const args = JSON.stringify(value)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id, name, arguments: args },
  }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

function taskPacketWorkerReport(overrides = {}) {
  return {
    status: 'done',
    artifacts: ['repo-a: README.md'],
    verification: ['The edit tool call updated README.md in the task worktree.'],
    unresolved: ['No open questions remain.'],
    continuation: 'Ready for Domain Lead verification and integration.',
    commits: [],
    ...overrides,
  }
}

test('real Host: a write Worker granted [read, write, bash] sees and calls edit, while unassigned tools stay denied', async () => {
  const provider = 'harness-packet-edit'
  const visibleTools = []
  let guardDenial
  class TargetedEditWorkerAdapter extends LlmAdapter {
    async *stream(options) {
      if (!isTaskPacketWorkerRequest(options)) {
        yield* emitTaskPacketText('final answer')
        return
      }
      if (options.messages.at(-1)?.role !== 'tool') {
        visibleTools.push((options.tools ?? []).map(tool => tool.name))
        const workerAgent = ctx.agents.get(options.sessionId)
        assert.ok(workerAgent !== undefined, 'the Worker Agent exists while its request is live')
        guardDenial = ctx.tools.checkGuards({ name: 'cua_run_code', arguments: {}, agent: workerAgent })
        yield* emitTaskPacketToolCall('edit', {
          file_path: editTarget,
          old_string: '# fixture',
          new_string: '# edited by the Worker through edit',
        })
        return
      }
      yield* emitTaskPacketText(JSON.stringify(taskPacketWorkerReport()))
    }
  }
  // The adapter is built before the worktree exists, so the target path is
  // filled in before the Worker is dispatched.
  let editTarget
  const disposeAdapter = ctx.llm.registerAdapter([provider], new TargetedEditWorkerAdapter())
  const disposeCua = ctx.tools.register({
    name: 'cua_run_code',
    description: 'Unassigned CUA probe tool that the Worker must never see or call.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute() { return 'cua executed' },
  })
  try {
    const { workspace, agent } = await createBoundWorkspaceWithRepos(
      'packet-worker-edit',
      ['repo-a'],
      { provider, model: 'fake-model' },
    )
    await writeTicket(
      workspace,
      'demo',
      '01-build-widget.md',
      '# 01: Build widget\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    )
    await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
    editTarget = join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget', 'repo-a', 'README.md')
    assert.equal(await readFile(editTarget, 'utf8'), '# fixture\n')

    const dispatched = await callTool(ctx, agent, WORKER_TOOL, packetArgs({
      repos: [{
        repo: 'repo-a',
        writablePaths: ['README.md'],
        writableModules: [],
        testEnvironment: 'pnpm test',
        testEvidence: 'pnpm test passes',
      }],
    }))
    assert.equal(dispatched.isError, false, dispatched.text)
    assert.equal(dispatched.result.value.outcome, 'done', dispatched.result.value.message)
    assert.equal(dispatched.result.value.execution, 'review')
    assert.equal(
      await readFile(editTarget, 'utf8'),
      '# edited by the Worker through edit\n',
      'the real edit tool executed on the task worktree',
    )
  } finally {
    disposeCua()
    disposeAdapter()
  }

  assert.equal(visibleTools.length, 1, 'the Worker made one model request offering its tools')
  const offered = visibleTools[0]
  for (const allowed of ['read', 'write', 'bash', 'edit']) {
    assert.ok(offered.includes(allowed), `the write Worker sees ${allowed}: ${offered.join(', ')}`)
  }
  for (const denied of ['cua_run_code', 'apply_patch', 'glob', 'grep', 'subagent', 'skill']) {
    assert.equal(offered.includes(denied), false, `the write Worker does not see unassigned ${denied}`)
  }
  assert.equal(guardDenial?.info?.code, 'WORKER_TOOL_NOT_ALLOWED',
    'the worker-policy guard still refuses an unassigned cua_run_code call')
})

test('real Host: a read-only Worker still sees no edit or bash and its guard refuses both', async () => {
  const provider = 'harness-packet-readonly'
  const visibleTools = []
  const denials = {}
  class ReadOnlyWorkerAdapter extends LlmAdapter {
    async *stream(options) {
      if (!isTaskPacketWorkerRequest(options) || options.messages.at(-1)?.role === 'tool') {
        yield* emitTaskPacketText(JSON.stringify(taskPacketWorkerReport({
          artifacts: [],
          verification: ['Read-only inspection only.'],
        })))
        return
      }
      visibleTools.push((options.tools ?? []).map(tool => tool.name))
      const workerAgent = ctx.agents.get(options.sessionId)
      assert.ok(workerAgent !== undefined, 'the read-only Worker Agent exists while its request is live')
      for (const name of ['edit', 'bash', 'write']) {
        denials[name] = ctx.tools.checkGuards({ name, arguments: {}, agent: workerAgent })?.info?.code
      }
      yield* emitTaskPacketText(JSON.stringify(taskPacketWorkerReport({
        artifacts: [],
        verification: ['Read-only inspection only.'],
      })))
    }
  }
  const disposeAdapter = ctx.llm.registerAdapter([provider], new ReadOnlyWorkerAdapter())
  try {
    const { workspace, agent } = await createBoundWorkspaceWithRepos(
      'packet-worker-readonly',
      ['repo-a'],
      { provider, model: 'fake-model' },
    )
    await writeTicket(
      workspace,
      'demo',
      '01-build-widget.md',
      '# 01: Build widget\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    )
    const dispatched = await callTool(ctx, agent, WORKER_TOOL, packetArgs({
      readOnly: true,
      repos: [],
      permissions: {
        tools: ['read', 'glob', 'grep'],
        skills: [],
        readBoundary: ['Read the assigned docs only.'],
        writeBoundary: ['No writes: this is a read-only Task.'],
        whenToReportOrAsk: ['Report missing information as blocked instead of expanding the scope.'],
      },
    }))
    assert.equal(dispatched.isError, false, dispatched.text)
    assert.equal(dispatched.result.value.outcome, 'done', dispatched.result.value.message)
    assert.equal(dispatched.result.value.readOnly, true)
  } finally {
    disposeAdapter()
  }
  assert.equal(visibleTools.length, 1)
  for (const allowed of ['read', 'glob', 'grep']) {
    assert.ok(visibleTools[0].includes(allowed), `the read-only Worker sees ${allowed}`)
  }
  for (const denied of ['edit', 'bash', 'write', 'apply_patch', 'cua_run_code']) {
    assert.equal(visibleTools[0].includes(denied), false, `the read-only Worker never sees ${denied}`)
  }
  for (const name of ['edit', 'bash', 'write']) {
    assert.equal(denials[name], 'WORKER_TOOL_NOT_ALLOWED', `the guard refuses ${name} for the read-only Worker`)
  }
})
