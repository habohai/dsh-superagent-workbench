import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callTool,
  createWorkbenchWorkspace,
  runGit,
  workspaceIndexV2,
} from './helpers/workspace-fixture.mjs'
import { provisionTestOrchestrator } from './helpers/test-orchestrator-grant.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'
const PACKET_TOOL = 'superagent_task_packet'
const RUN_TOOL = 'superagent_run'
const CONTRACT_TAG_TOOL = 'superagent_contract_tag'

let host
let ctx
let pluginModule
let LlmAdapter
const handles = []
const disposers = []
let adapterCounter = 0

before(async () => {
  host = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
`,
  })
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
})

after(async () => {
  for (const dispose of disposers.reverse()) {
    try {
      dispose()
    } catch {
      // The Host may already have disposed the registration.
    }
  }
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function newAgent(sessionId, cwd, provider) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider, model: 'fake-model' },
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

function nextProvider(label) {
  adapterCounter += 1
  return `contract-${label}-${adapterCounter}`
}

/**
 * Create a bound Workspace whose v2 repository table has contract-a,
 * contract-b (both type contract) and api (dev).
 * `contracts` decides which contract tag each contract row records.
 */
async function createContractWorkspace(label, contracts = {}, provider = 'harness-fake') {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const definitions = [
    { slot: 'contract-a', type: 'contract' },
    { slot: 'contract-b', type: 'contract' },
    { slot: 'api', type: 'dev' },
  ]
  const repos = definitions.map(definition => ({
    slot: definition.slot,
    main: join(base, `${definition.slot}-main`),
    branch: `feature/${label}-${definition.slot}`,
  }))
  await createWorkbenchWorkspace(workspace, { title: `${label} workbench`, repos })
  const rows = definitions.map((definition) => {
    const contract = contracts[definition.slot]
    return {
      slot: definition.slot,
      type: definition.type,
      repository: `.git/${definition.slot}`,
      branch: repos.find(repo => repo.slot === definition.slot).branch,
      ...(contract === undefined ? {} : { contract }),
    }
  })
  await writeFile(join(workspace, 'WORKSPACE.md'), workspaceIndexV2(`${label} workbench`, rows), 'utf8')
  const agent = await newAgent(`${label}-main`, base, provider)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), agent, repos }
}

async function writeTicket(workspace, feature, fileName) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(
    path,
    `# 01: Build widget\n\n**What to build:** Build the header widget.\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n- [ ] Preserve this checklist item\n`,
    'utf8',
  )
  return path
}

function runPlan(feature, number, slots) {
  return {
    task: `${feature}/${number}`,
    goal: 'Build the header widget.',
    acceptance: ['The header renders the blue widget.', 'The test command passes.'],
    nonGoals: ['Do not change unrelated components.'],
    readOnly: false,
    repos: slots.map(slot => ({
      repo: slot,
      writablePaths: [`src/task-${number}.ts`],
      writableModules: ['widget'],
      testEnvironment: 'node --test',
      testEvidence: 'node --test passes',
    })),
    facts: [],
    permissions: {
      tools: ['read', 'write', 'bash'],
      skills: [],
      readBoundary: ['Read the assigned task worktree and Workspace docs.'],
      writeBoundary: ['Write only the listed paths in the assigned task worktree.'],
      whenToReportOrAsk: ['Ask the planning Session before widening the scope.'],
    },
  }
}

function packetArgs(repos) {
  return {
    feature: 'demo',
    task: 'demo/01',
    goal: 'Build the header widget.',
    acceptance: ['The header renders the blue widget.', 'The test command passes.'],
    nonGoals: ['Do not change unrelated components.'],
    readOnly: false,
    repos,
    facts: [],
    permissions: {
      tools: ['read', 'write', 'bash'],
      skills: [],
      readBoundary: ['Read the assigned task worktree and Workspace docs.'],
      writeBoundary: ['Write only the listed paths in the assigned task worktree.'],
      whenToReportOrAsk: ['Ask the planning Session before widening the scope.'],
    },
  }
}

function resource(slot) {
  return {
    repo: slot,
    writablePaths: ['src/task-01.ts'],
    writableModules: ['widget'],
    testEnvironment: 'node --test',
    testEvidence: 'node --test passes',
  }
}

function report() {
  return {
    status: 'done',
    artifacts: ['contract-a: src/task-01.ts', 'contract-b: src/task-01.ts'],
    verification: ['node --test passed'],
    unresolved: [],
    continuation: 'Done.',
  }
}

async function* emitText(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* emitStructured(value, id = 'report-call') {
  const args = JSON.stringify(value)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name: 'structured_output', argumentsDelta: args }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id, name: 'structured_output', arguments: args },
  }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

function registerAdapter(provider, handler) {
  const calls = []
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      calls.push(options)
      yield* handler(options)
    }
  }
  const dispose = ctx.llm.registerAdapter([provider], new ScriptedAdapter())
  disposers.push(dispose)
  return calls
}

function promptText(options) {
  return (options.messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
}

function parseWorkerPrompt(options) {
  const text = promptText(options)
  return {
    text,
    taskId: /# Task Packet (\S+) —/u.exec(text)?.[1],
    worktrees: [...text.matchAll(/^  - Task worktree: (.+)$/gmu)].map(match => match[1].trim()),
  }
}

async function commitWorkerWorktrees(info, taskId) {
  const number = taskId.split('/').pop() ?? 'task'
  const file = `src/task-${number}.ts`
  for (const worktree of info.worktrees) {
    await mkdir(join(worktree, 'src'), { recursive: true })
    await writeFile(join(worktree, file), `task ${taskId} ${basename(worktree)}\n`, 'utf8')
    runGit(['add', file], worktree)
    runGit(['commit', '-q', '-m', `task ${taskId} ${basename(worktree)}`], worktree)
  }
}

function scriptedWorker() {
  return async function* worker(options) {
    const info = parseWorkerPrompt(options)
    assert.ok(info.taskId, 'the Worker received a parseable Task Packet')
    await commitWorkerWorktrees(info, info.taskId)
    yield* emitStructured({
      ...report(),
      commits: info.worktrees.map(worktree => runGit(['rev-parse', 'HEAD'], worktree).trim()),
    })
  }
}

/** One adapter: Workers get a done Report, main-session turns just acknowledge. */
function workerAdapter() {
  const worker = scriptedWorker()
  return async function* adapter(options) {
    const isWorker = (options.tools ?? []).some(tool => tool.name === 'structured_output')
    if (isWorker) {
      yield* worker(options)
      return
    }
    yield* emitText('acknowledged')
  }
}

async function followupUser(agent, text, skillName = 'workspace-run') {
  agent.followup({
    id: `user-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  assert.ok(
    events.some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === skillName),
    `the real Host injected the ${skillName} skill instructions for the user message`,
  )
}

async function issueGrant(agent, feature) {
  const provisioned = await provisionTestOrchestrator(agent, feature)
  return provisioned.grantId
}

test('two contract repositories keep their own tags and the Task Packet references both of them', async () => {
  const provider = nextProvider('multi-tag')
  const calls = registerAdapter(provider, workerAdapter())
  const { base, workspace, agent } = await createContractWorkspace('contract-multi', {
    'contract-a': 'v1.0.0',
    'contract-b': 'v2.0.0',
  }, provider)
  runGit(['tag', 'v1.0.0'], join(base, 'contract-a-main'))
  runGit(['tag', 'v2.0.0'], join(base, 'contract-b-main'))
  await writeTicket(workspace, 'demo', '01-build-widget.md')

  // The Task Packet validation accepts two contract repositories, each with
  // its own existing tag, and records the tag on each resource.
  const created = await callTool(ctx, agent, TASK_TOOL, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/01',
    repos: ['contract-a', 'contract-b'],
  })
  assert.equal(created.isError, false, created.text)
  const validated = await callTool(ctx, agent, PACKET_TOOL, packetArgs([
    resource('contract-a'),
    resource('contract-b'),
  ]))
  assert.equal(validated.isError, false, validated.text)
  const value = validated.result.value
  assert.deepEqual(
    value.packet.resources.repos.map(repo => [repo.repo, repo.contractTag]),
    [['contract-a', 'v1.0.0'], ['contract-b', 'v2.0.0']],
    'the Task Packet carries each contract repository\'s own tag',
  )
  assert.match(value.markdown, /Contract tag: v1\.0\.0/u)
  assert.match(value.markdown, /Contract tag: v2\.0\.0/u)
  const contracts = await readFile(join(workspace, '.scratch', 'demo', 'context', '01', 'contracts.md'), 'utf8')
  assert.match(contracts, /contract-a/u)
  assert.match(contracts, /v1\.0\.0/u)
  assert.match(contracts, /contract-b/u)
  assert.match(contracts, /v2\.0\.0/u)

  // The run starts after the preflight and the Worker receives both tags.
  await followupUser(agent, '/workspace-run')
  const grantId = await issueGrant(agent, 'demo')
  const started = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01', ['contract-a', 'contract-b'])],
  })
  assert.equal(started.isError, false, started.text)
  assert.equal(started.result.value.status, 'completed')

  const workerCalls = calls.filter(call => String(call.sessionId) !== String(agent.id))
  assert.equal(workerCalls.length, 1)
  const text = promptText(workerCalls[0])
  assert.match(text, /Contract tag: v1\.0\.0/u)
  assert.match(text, /Contract tag: v2\.0\.0/u)

  const ticket = await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-build-widget.md'), 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.equal(
    await readFile(join(workspace, 'contract-a', 'src', 'task-01.ts'), 'utf8'),
    'task demo/01 contract-a\n',
  )
  assert.equal(
    await readFile(join(workspace, 'contract-b', 'src', 'task-01.ts'), 'utf8'),
    'task demo/01 contract-b\n',
  )
})

test('a missing contract tag makes Task Packet validation refuse without writing a context reference', async () => {
  const { base, workspace, agent } = await createContractWorkspace('contract-packet-refuse', {
    'contract-a': 'v1.0.0',
    // contract-b records no tag
  })
  runGit(['tag', 'v1.0.0'], join(base, 'contract-a-main'))
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  const created = await callTool(ctx, agent, TASK_TOOL, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/01',
    repos: ['contract-a', 'contract-b'],
  })
  assert.equal(created.isError, false, created.text)

  const refused = await callTool(ctx, agent, PACKET_TOOL, packetArgs([
    resource('contract-a'),
    resource('contract-b'),
  ]))
  assert.equal(refused.isError, true, refused.text)
  assert.match(refused.text, /contract-b/u)
  assert.match(refused.text, /no contract tag recorded/u)
  assert.equal(
    await pathExists(join(workspace, '.scratch', 'demo', 'context', '01', 'contracts.md')),
    false,
    'no Task Packet context (and no invalid tag reference) is written when the tag is missing',
  )

  // A recorded tag that does not exist in the contract repository is refused too.
  const indexPath = join(workspace, 'WORKSPACE.md')
  const original = await readFile(indexPath, 'utf8')
  await writeFile(indexPath, original.replace(
    '| `contract-b` | contract | `.git/contract-b` | `feature/contract-packet-refuse-contract-b` | - | `contract-b` |',
    '| `contract-b` | contract | `.git/contract-b` | `feature/contract-packet-refuse-contract-b` | `v9.9.9` | `contract-b` |',
  ), 'utf8')
  const missing = await callTool(ctx, agent, PACKET_TOOL, packetArgs([
    resource('contract-a'),
    resource('contract-b'),
  ]))
  assert.equal(missing.isError, true, missing.text)
  assert.match(missing.text, /contract-b/u)
  assert.match(missing.text, /v9\.9\.9/u)

  // Supplying an existing tag lets both the Task Packet and its context through.
  const set = await callTool(ctx, agent, CONTRACT_TAG_TOOL, {
    action: 'set',
    repo: 'contract-b',
    tag: 'v2.0.0',
  })
  assert.equal(set.isError, true, 'v2.0.0 does not exist yet, so the table is not changed')
  runGit(['tag', 'v2.0.0'], join(base, 'contract-b-main'))
  const recorded = await callTool(ctx, agent, CONTRACT_TAG_TOOL, {
    action: 'set',
    repo: 'contract-b',
    tag: 'v2.0.0',
  })
  assert.equal(recorded.isError, false, recorded.text)
  const passed = await callTool(ctx, agent, PACKET_TOOL, packetArgs([
    resource('contract-a'),
    resource('contract-b'),
  ]))
  assert.equal(passed.isError, false, passed.text)
  assert.deepEqual(
    passed.result.value.packet.resources.repos.map(repo => [repo.repo, repo.contractTag]),
    [['contract-a', 'v1.0.0'], ['contract-b', 'v2.0.0']],
  )
})

test('a missing tag refuses the run start and raises a need_you row; it passes after the tag is supplied', async () => {
  const provider = nextProvider('missing-tag')
  const calls = registerAdapter(provider, workerAdapter())
  const { base, workspace, agent } = await createContractWorkspace('contract-run', {
    'contract-a': 'v1.0.0',
    // contract-b records no tag
  }, provider)
  runGit(['tag', 'v1.0.0'], join(base, 'contract-a-main'))
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const ticketBefore = await readFile(ticketPath, 'utf8')
  await followupUser(agent, '/workspace-run')
  const grantId = await issueGrant(agent, 'demo')
  const plan = runPlan('demo', '01', ['contract-a', 'contract-b'])

  const callsBeforeRefusal = calls.length
  const refused = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [plan],
  })
  assert.equal(refused.isError, true, refused.text)
  assert.match(refused.text, /contract-tag-missing/u)
  assert.match(refused.text, /contract-b/u)
  assert.match(refused.text, /no contract tag recorded/u)

  // No run was started, no run record exists, and no Worker was dispatched.
  const status = await callTool(ctx, agent, RUN_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(status.isError, false, status.text)
  assert.equal(status.result.value.run, undefined, 'a refused start writes no run record')
  assert.equal(calls.length, callsBeforeRefusal, 'no Worker / model turn ran for the refused start')
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore, 'the ticket is unchanged')

  // The need_you row names the contract repository without a tag.
  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const rows = needYou.result.value.tasks
  const row = rows.find(task => task.id === 'contract-tag-missing:demo')
  assert.ok(row, 'need_you derives a contract-tag-missing row for the feature')
  assert.equal(row.stage, 'person')
  assert.equal(row.waitsFor, 'blocked')
  assert.match(row.title, /contract-b/u)
  assert.match(row.title, /no contract tag recorded/u)
  assert.equal(
    rows.some(task => task.id === 'demo/01' && task.stage === 'person'),
    false,
    'the Task itself never became a person-stage ticket',
  )
  assert.match(needYou.text, /contract-tag-missing:demo/u)

  // The same grant is still unstarted: a retry without a fix is refused again
  // (not grant-already-started), so the refusal never consumed the grant.
  const again = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [plan],
  })
  assert.equal(again.isError, true, again.text)
  assert.match(again.text, /contract-tag-missing/u)

  // A human supplies the tag (chosen from the contract repository's local tags).
  const listed = await callTool(ctx, agent, CONTRACT_TAG_TOOL, { action: 'list' })
  assert.equal(listed.isError, false, listed.text)
  const contractB = listed.result.value.repositories.find(repo => repo.repo === 'contract-b')
  assert.ok(contractB)
  assert.equal(contractB.contract, undefined)
  assert.deepEqual(contractB.tags, [], 'the contract repository has no local tag to choose yet')
  runGit(['tag', 'v2.0.0'], join(base, 'contract-b-main'))
  const listedAfterTag = await callTool(ctx, agent, CONTRACT_TAG_TOOL, { action: 'list' })
  const contractBAfterTag = listedAfterTag.result.value.repositories.find(repo => repo.repo === 'contract-b')
  assert.ok(contractBAfterTag.tags.includes('v2.0.0'), 'the new local tag is offered for choosing')

  const recorded = await callTool(ctx, agent, CONTRACT_TAG_TOOL, {
    action: 'set',
    repo: 'contract-b',
    tag: 'v2.0.0',
  })
  assert.equal(recorded.isError, false, recorded.text)
  assert.equal(recorded.result.value.changed, true)
  assert.match(await readFile(join(workspace, 'WORKSPACE.md'), 'utf8'), /v2\.0\.0/u)

  // The same grant and plan now pass the preflight and the run completes.
  const started = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [plan],
  })
  assert.equal(started.isError, false, started.text)
  assert.equal(started.result.value.status, 'completed')

  const workerCalls = calls.filter(call => String(call.sessionId) !== String(agent.id))
  assert.equal(workerCalls.length, 1)
  const text = promptText(workerCalls[0])
  assert.match(text, /Contract tag: v1\.0\.0/u)
  assert.match(text, /Contract tag: v2\.0\.0/u)

  const cleared = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(cleared.isError, false, cleared.text)
  assert.equal(
    cleared.result.value.tasks.some(task => task.id === 'contract-tag-missing:demo'),
    false,
    'a successful start clears the contract-tag need_you row',
  )
})

test('superagent_contract_tag lists local tags, records a valid tag, and refuses an invalid one', async () => {
  const { base, workspace, agent } = await createContractWorkspace('contract-tool', {
    'contract-a': 'v1.0.0',
  })
  runGit(['tag', 'v1.0.0'], join(base, 'contract-a-main'))
  runGit(['tag', 'v2.0.0'], join(base, 'contract-b-main'))
  runGit(['tag', 'v2.1.0'], join(base, 'contract-b-main'))

  const listed = await callTool(ctx, agent, CONTRACT_TAG_TOOL, { action: 'list' })
  assert.equal(listed.isError, false, listed.text)
  const repositories = listed.result.value.repositories
  assert.deepEqual(repositories.map(repo => repo.repo), ['contract-a', 'contract-b'],
    'only contract rows are returned (the dev repository has no contract tag)')
  const contractA = repositories.find(repo => repo.repo === 'contract-a')
  assert.equal(contractA.contract, 'v1.0.0')
  assert.equal(contractA.tagExists, true)
  assert.ok(contractA.tags.includes('v1.0.0'))
  const contractB = repositories.find(repo => repo.repo === 'contract-b')
  assert.equal(contractB.contract, undefined, 'contract-b records no tag yet')
  assert.deepEqual([...contractB.tags].sort(), ['v2.0.0', 'v2.1.0'])

  const indexPath = join(workspace, 'WORKSPACE.md')
  const before = await readFile(indexPath, 'utf8')
  const invalid = await callTool(ctx, agent, CONTRACT_TAG_TOOL, {
    action: 'set',
    repo: 'contract-b',
    tag: 'v9.9.9',
  })
  assert.equal(invalid.isError, true, invalid.text)
  assert.match(invalid.text, /v9\.9\.9/u)
  assert.match(invalid.text, /does not exist/u)
  assert.equal(await readFile(indexPath, 'utf8'), before,
    'a non-existent tag is refused and the repository table is unchanged')

  const notContract = await callTool(ctx, agent, CONTRACT_TAG_TOOL, {
    action: 'set',
    repo: 'api',
    tag: 'v1.0.0',
  })
  assert.equal(notContract.isError, true, notContract.text)
  assert.match(notContract.text, /contract/u)

  const set = await callTool(ctx, agent, CONTRACT_TAG_TOOL, {
    action: 'set',
    repo: 'contract-b',
    tag: 'v2.0.0',
  })
  assert.equal(set.isError, false, set.text)
  assert.equal(set.result.value.changed, true)
  const after = await readFile(indexPath, 'utf8')
  assert.match(after, /\| `contract-b` \| contract \|[^\n]*\| `v2\.0\.0` \| `contract-b` \|/u)

  const again = await callTool(ctx, agent, CONTRACT_TAG_TOOL, {
    action: 'set',
    repo: 'contract-b',
    tag: 'v2.0.0',
  })
  assert.equal(again.isError, false, again.text)
  assert.equal(again.result.value.changed, false)

  const listedAfter = await callTool(ctx, agent, CONTRACT_TAG_TOOL, { action: 'list' })
  const contractBAfter = listedAfter.result.value.repositories.find(repo => repo.repo === 'contract-b')
  assert.equal(contractBAfter.contract, 'v2.0.0')
  assert.equal(contractBAfter.tagExists, true)
})

test('a recorded contract tag that does not exist locally refuses the run and names the tag in need_you', async () => {
  const provider = nextProvider('deleted-tag')
  registerAdapter(provider, async function* (options) {
    assert.equal(
      (options.tools ?? []).some(tool => tool.name === 'structured_output'),
      false,
      'no Worker may start when the recorded tag does not exist',
    )
    yield* emitText('acknowledged')
  })
  const { workspace, agent } = await createContractWorkspace('contract-deleted', {
    'contract-a': 'v1.0.0',
  })
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await followupUser(agent, '/workspace-run')
  const grantId = await issueGrant(agent, 'demo')
  const refused = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01', ['contract-a'])],
  })
  assert.equal(refused.isError, true, refused.text)
  assert.match(refused.text, /contract-a/u)
  assert.match(refused.text, /v1\.0\.0/u)

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  const row = needYou.result.value.tasks.find(task => task.id === 'contract-tag-missing:demo')
  assert.ok(row, 'need_you names the repository and the missing tag')
  assert.match(row.title, /contract-a/u)
  assert.match(row.title, /v1\.0\.0/u)
  assert.match(row.title, /does not exist/u)
})
