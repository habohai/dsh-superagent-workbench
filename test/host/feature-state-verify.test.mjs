import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool } from './helpers/workspace-fixture.mjs'

const STATUS_TOOL = 'superagent_status'
const WORKSPACE_TOOL = 'superagent_workspace'

let host
let ctx
let pluginModule
let adapterDispose
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  // A non-empty profile verify.repos fallback: the state must say the
  // Workspace IS configured even without a .scratch/verify-config.json file.
  await ctx.plugin(pluginModule, pluginModule.Config({
    verify: {
      timing: 'each',
      repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 600_000 } },
    },
  }))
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

async function newAgent(sessionId, cwd) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  handles.push(handle)
  return handle.agent
}

async function createBoundLead(base, label, root, title) {
  const initiator = await newAgent(label, base)
  const created = await callTool(ctx, initiator, WORKSPACE_TOOL, { action: 'create', path: root, title })
  assert.equal(created.isError, false, created.text)
  const planningSessionId = created.result.value.workspace.planningSessionId
  assert.ok(planningSessionId)
  const agent = ctx.agents.get(planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  return agent
}

async function writeFeature(root, feature) {
  const directory = join(root, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
  await writeFile(
    join(directory, '01-task.md'),
    `# 01: Task 01

**What to build:** Exercise the unconfigured-verification state.

**Docs domain:** verify

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** pending
**Worker:** none
**Reports:** none
`,
    'utf8',
  )
}

test('the real Host state reports a profile verify.repos fallback as configured and a Workspace file takes over', async () => {
  const base = await mkdtemp(join(host.home, 'feature-state-verify-'))
  const root = join(base, 'feat-verify')
  const agent = await createBoundLead(base, 'feature-state-verify-agent', root, 'Verify State Workspace')
  await writeFeature(root, 'demo')

  // No Workspace file: the profile verify.repos fallback is the effective
  // config, so the state must NOT report "unconfigured".
  const viaProfile = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(viaProfile.isError, false, viaProfile.text)
  const profileState = viaProfile.result.value
  assert.equal(profileState.verify?.status, 'configured')
  assert.equal(profileState.verify?.source, 'profile')
  assert.equal(profileState.verify?.unconfigured, false)
  assert.equal(profileState.verify?.reminder, undefined)
  assert.equal(profileState.features[0]?.stage, 'ready', 'the configured fallback does not block the run')
  assert.equal(profileState.features[0]?.schedulability?.schedulable, true)

  // Writing the Workspace file takes over as the configured source.
  await mkdir(join(root, '.scratch'), { recursive: true })
  await writeFile(
    join(root, '.scratch', 'verify-config.json'),
    `${JSON.stringify({ timing: 'closeout', repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 600_000 } } })}\n`,
    'utf8',
  )
  const viaFile = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(viaFile.isError, false, viaFile.text)
  assert.equal(viaFile.result.value.verify?.status, 'configured')
  assert.equal(viaFile.result.value.verify?.source, 'workspace')
  assert.equal(viaFile.result.value.verify?.unconfigured, false)

  await rm(base, { recursive: true, force: true })
})

test('the real Host state names the unconfigured verification and reminds the Domain Lead without blocking the run', async () => {
  // A separate Host with the empty default profile verify.repos table: the
  // Workspace has no file and no fallback, so the state must say so.
  const bare = await openRealHost()
  try {
    const bareModule = await import(pathToFileURL(join(bare.workspace, 'lib', 'index.js')).href)
    const bareCtx = bare.ctx
    await bareCtx.plugin(bareModule, bareModule.Config({}))
    const { LlmAdapter } = await import(
      pathToFileURL(join(bare.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    class BareAdapter extends LlmAdapter {
      async *stream() {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'acknowledged' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'acknowledged' } }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    const dispose = bareCtx.llm.registerAdapter(['harness-fake'], new BareAdapter())
    const base = await mkdtemp(join(bare.home, 'feature-state-verify-bare-'))
    try {
      const initiatorHandle = await bareCtx.agents.create({
        sessionId: 'feature-state-verify-bare-agent',
        meta: { cwd: base },
        agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      })
      const root = join(base, 'feat-bare')
      const created = await callTool(bareCtx, initiatorHandle.agent, WORKSPACE_TOOL, {
        action: 'create',
        path: root,
        title: 'Bare Verify Workspace',
      })
      assert.equal(created.isError, false, created.text)
      const lead = bareCtx.agents.get(created.result.value.workspace.planningSessionId)
      assert.ok(lead, 'the created Domain Lead is live')
      const deadline = Date.now() + 5000
      while (lead.status !== 'idle' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      await lead.whenIdle()

      await writeFeature(root, 'demo')
      const result = await callTool(bareCtx, lead, STATUS_TOOL, {})
      assert.equal(result.isError, false, result.text)
      const state = result.result.value
      assert.equal(state.verify?.status, 'unconfigured')
      assert.equal(state.verify?.unconfigured, true)
      assert.equal(state.verify?.nextStep, 'probe-and-confirm')
      assert.match(state.verify?.reminder ?? '', /Domain Lead/)
      assert.match(state.verify?.reminder ?? '', /human confirm/i)
      assert.equal(state.features[0]?.stage, 'ready')
      assert.equal(state.features[0]?.schedulability?.schedulable, true)
      await initiatorHandle.dispose()
    } finally {
      dispose()
      await rm(base, { recursive: true, force: true })
    }
  } finally {
    await bare.close()
  }
})
