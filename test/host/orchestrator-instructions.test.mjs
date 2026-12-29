/**
 * Real-Host checks for the orchestrator Session cwd and the DSH AGENTS.md
 * chain: the orchestrator is created at `.scratch/<feature>/`, the Worker
 * keeps the task-root cwd, and both still resolve their Workspace through
 * the delegation root rather than through the cwd.
 *
 * Each Workspace lives under the OS temp root with no `.git` in any ancestor:
 * the configured `WORKSPACE.md` project-root marker is what anchors the chain at
 * the Workspace root so the workspace-level and feature-level instructions load.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { callTool } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import { deferred, emitText, emitToolCall, runPlan } from './helpers/workspace-run-script.mjs'
import {
  RUN_TOOL,
  TASK_TOOL,
  createBoundWorkspaceWithRepos,
  ctx,
  host,
  followupUser,
  lastToolMessageText,
  nextProvider,
  orchestratorModule,
  pathExists,
  registerAdapter,
  runModule,
  sameActivationRunDirector,
  waitUntil,
  writeTicket,
} from './helpers/orchestrator-fixture.mjs'

/** Concatenated text of every durable agent-instructions message in a Session log. */
function instructionText(events) {
  return events
    .filter(event => event.type === 'user/message' && event.data.source?.kind === 'agent-instructions')
    .map(event => event.data.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join(''))
    .join('\n')
}

/** Concatenated text of one Session's durable user messages. */
function userMessageText(events) {
  return events
    .filter(event => event.type === 'user/message')
    .map(event => {
      const content = event.data?.content
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      return content.filter(block => block?.type === 'text').map(block => block.text).join('')
    })
    .join('\n')
}

/** Record the cwd each freshly created Agent received at creation time. */
function watchCreatedAgents() {
  const created = []
  const dispose = ctx.on('agent/created', ({ agent }) => {
    created.push({
      id: String(agent.id),
      cwd: ctx.workingDirectory.get(agent.session),
      header: agent.session.header,
    })
  }, { global: true })
  return { created, dispose }
}

async function writeFeatureInstructions(workspace, feature, marker) {
  await mkdir(join(workspace, '.scratch', feature), { recursive: true })
  await writeFile(
    join(workspace, '.scratch', feature, 'AGENTS.md'),
    `# ${feature} feature instructions\n\n${marker}\n`,
    'utf8',
  )
  return join(workspace, '.scratch', feature)
}

/**
 * A fresh base under the OS temp root, outside this repository and any other
 * `.git` checkout: the default DSH project-root marker cannot anchor the
 * instruction chain here.
 */
async function markerlessBase(label) {
  return mkdtemp(join(tmpdir(), `dsh-${label}-`))
}

/** Whether `directory` or one of its ancestors contains a `.git` entry. */
async function hasGitAmongAncestors(directory) {
  let current = directory
  for (;;) {
    if (await pathExists(join(current, '.git'))) return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

test('the orchestrator starts in .scratch/<feature>/, loads both instruction levels, and still resolves the grant-root Workspace', async (t) => {
  const base = await markerlessBase('orch-instructions')
  t.after(() => rm(base, { recursive: true, force: true }))
  const provider = nextProvider('orch-instructions')
  const featureMarker = `FEATURE-INSTRUCTION-${Math.random().toString(36).slice(2)}`
  let orchestratorStep = 0
  let taskListText = ''
  registerAdapter(provider, {
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      if (orchestratorStep === 0) {
        orchestratorStep = 1
        // The orchestrator is bound to its Workspace only through the grant
        // scope; a cwd-based resolution would not find the Workspace.
        yield* emitToolCall(TASK_TOOL, { action: 'list', feature: 'demo' })
        return
      }
      taskListText = lastToolMessageText(options)
      yield* emitText('orchestrator inspected its instructions')
    },
    worker: async function* () {
      throw new Error('this test does not dispatch a Worker')
    },
  })
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-instructions', ['repo-a'], provider, { base })
  assert.equal(await hasGitAmongAncestors(workspace), false, 'the Workspace has no .git marker above it')
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  assert.ok(ticketPath.startsWith(join(workspace, '.scratch', 'demo')))
  const featureDir = await writeFeatureInstructions(workspace, 'demo', featureMarker)

  const { created, dispose } = watchCreatedAgents()
  try {
    await followupUser(agent, 'run this feature')
    const controller = await ensureTestController(ctx, host, provider)
const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
  action: 'delegate',
  workspace,
  feature: 'demo',
  plan: [runPlan('demo', '01')],
})
    assert.equal(delegated.isError, false, delegated.text)
    const value = delegated.result.value

    await waitUntil(() => taskListText !== '', 'the orchestrator to list its Tasks')

    const orchestrator = created.find(entry => entry.id === value.orchestrator)
    assert.ok(orchestrator, 'the orchestrator Session was created')
    assert.equal(orchestrator.cwd, featureDir, 'the orchestrator Session cwd is .scratch/<feature>/')
    assert.notEqual(orchestrator.cwd, workspace, 'the orchestrator no longer starts at the grant root')

    // Two instruction levels reach the orchestrator: the workspace-level
    // AGENTS.md chain entry and the feature-level AGENTS.md under its cwd.
    const log = await ctx.sessionQuery.readSession(value.orchestrator)
    const instructions = instructionText(log.events)
    assert.match(instructions, /Fixture entry file\./u, 'the workspace-level AGENTS.md is in the chain')
    assert.match(instructions, new RegExp(featureMarker, 'u'), 'the feature-level AGENTS.md is in the chain')

    // The role and report contract travels as the Session's initial activation
    // instruction, exactly once, and is NOT duplicated into the AGENTS.md
    // instruction chain: the feature/workspace instructions stay prose.
    const contract = orchestratorModule.orchestratorRoleContract({ workspace, feature: 'demo' })
    assert.equal(userMessageText(log.events).split(contract).length - 1, 1,
      'the initial activation delivers the role contract exactly once')
    assert.equal(instructions.includes('You are the run orchestrator'), false,
      'the role contract is not duplicated into the instruction chain')

    // `superagent_task list` succeeds without any Workspace argument: the
    // orchestrator resolved the Workspace from its delegation scope root, not
    // from its feature cwd.
    assert.match(taskListText, /Feature demo has 1 Task ticket/u, 'the grant-root Workspace resolved for the orchestrator')
    assert.match(taskListText, /demo\/01/u, 'the Task list comes from the delegated Workspace')
    assert.equal(taskListText.includes('workspace-not-found'), false, 'cwd-based Workspace resolution was not used')
  } finally {
    dispose()
  }
})

test('the Worker cwd is unchanged at the task root and its instruction chain also loads the feature AGENTS.md', async (t) => {
  const base = await markerlessBase('orch-instructions-worker')
  t.after(() => rm(base, { recursive: true, force: true }))
  const provider = nextProvider('orch-instructions-worker')
  const featureMarker = `FEATURE-INSTRUCTION-${Math.random().toString(36).slice(2)}`
  const finishGate = deferred()
  registerAdapter(provider, sameActivationRunDirector(finishGate))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-instructions-worker', ['repo-a'], provider, { base })
  assert.equal(await hasGitAmongAncestors(workspace), false, 'the Workspace has no .git marker above it')
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  const featureDir = await writeFeatureInstructions(workspace, 'demo', featureMarker)

  const { created, dispose } = watchCreatedAgents()
  try {
    await followupUser(agent, 'run this feature')
    const controller = await ensureTestController(ctx, host, provider)
const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
  action: 'delegate',
  workspace,
  feature: 'demo',
  plan: [runPlan('demo', '01')],
})
    assert.equal(delegated.isError, false, delegated.text)
    const value = delegated.result.value

    await waitUntil(async () => {
      const record = (await new runModule.WorkspaceRunStore().read())
        .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
      return record?.status === 'completed'
    }, 'the delegated run to complete and its Worker to finish')

    const orchestrator = created.find(entry => entry.id === value.orchestrator)
    assert.ok(orchestrator, 'the orchestrator Session was created')
    assert.equal(orchestrator.cwd, featureDir, 'the orchestrator cwd is the feature directory')

    const worker = created.find(entry => String(entry.header.parentSession) === value.orchestrator)
    assert.ok(worker, 'the run dispatched a Worker under the orchestrator')
    const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')
    assert.equal(worker.cwd, taskRoot, 'the Worker cwd is still the task root, not the feature directory')
    assert.notEqual(worker.cwd, featureDir)

    // The Worker keeps its task-root cwd and still receives both levels:
    // the workspace AGENTS.md and `.scratch/<feature>/AGENTS.md` are on the
    // instruction chain above it.
    const workerLog = await ctx.sessionQuery.readSession(worker.id)
    const workerInstructions = instructionText(workerLog.events)
    assert.match(workerInstructions, /Fixture entry file\./u, 'the Worker loads the workspace-level AGENTS.md')
    assert.match(workerInstructions, new RegExp(featureMarker, 'u'), 'the Worker loads the feature-level AGENTS.md')
  } finally {
    // Always let the scripted orchestrator settle, even when an assertion above fails.
    finishGate.resolve()
    dispose()
  }
})

test('delegate at the feature cwd still works when the feature has no AGENTS.md and keeps the workspace-level chain', async (t) => {
  const base = await markerlessBase('orch-instructions-missing')
  t.after(() => rm(base, { recursive: true, force: true }))
  const provider = nextProvider('orch-instructions-missing')
  let orchestratorCalls = 0
  let instructionsFromAdapter = ''
  registerAdapter(provider, {
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      orchestratorCalls += 1
      instructionsFromAdapter = (options.messages ?? [])
        .map(message => (Array.isArray(message.content)
          ? message.content.filter(block => block.type === 'text').map(block => block.text).join('')
          : String(message.content ?? '')))
        .join('\n')
      yield* emitText('orchestrator finished')
    },
    worker: async function* () {
      throw new Error('this test does not dispatch a Worker')
    },
  })
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-instructions-missing', ['repo-a'], provider, { base })
  assert.equal(await hasGitAmongAncestors(workspace), false, 'the Workspace has no .git marker above it')
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  const featureDir = join(workspace, '.scratch', 'demo')

  const { created, dispose } = watchCreatedAgents()
  try {
    await followupUser(agent, 'run this feature')
    const controller = await ensureTestController(ctx, host, provider)
const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
  action: 'delegate',
  workspace,
  feature: 'demo',
  plan: [runPlan('demo', '01')],
})
    assert.equal(delegated.isError, false, `delegate works without a feature AGENTS.md: ${delegated.text}`)
    const value = delegated.result.value

    await waitUntil(() => orchestratorCalls > 0, 'the orchestrator to make its first request')
    const orchestrator = created.find(entry => entry.id === value.orchestrator)
    assert.ok(orchestrator, 'the orchestrator Session was created')
    assert.equal(orchestrator.cwd, featureDir, 'the cwd is still the feature directory')

    // No feature-level file: nothing errors and the workspace-level
    // instructions are still the loaded chain (same shape as before).
    assert.match(instructionsFromAdapter, /Fixture entry file\./u)
    assert.equal(instructionsFromAdapter.includes('feature instructions'), false)
    const log = await ctx.sessionQuery.readSession(value.orchestrator)
    const instructions = instructionText(log.events)
    assert.match(instructions, /Fixture entry file\./u, 'the workspace-level AGENTS.md chain still loads')
  } finally {
    dispose()
  }
})
