import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { openRealHost } from './helpers/host.mjs'

let host
let ctx
let agentHandle
let parent
let pluginModule

const WORKSPACE_TOOL = 'superagent_workspace'

const toolCall = (id = 'contract-call') => ({
  type: 'tool-call',
  id,
  name: WORKSPACE_TOOL,
  arguments: JSON.stringify({ action: 'list' }),
})

const workspaceCall = async () => {
  const batch = await ctx.tools.execute({
    calls: [toolCall()],
    signal: new AbortController().signal,
  })
  return batch.results[0].result
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  if (ctx.get('tools') === undefined || ctx.get('skills') === undefined) {
    throw new Error('the real Host did not mount tools/skills')
  }
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  const config = pluginModule.Config({})
  await ctx.plugin(pluginModule, config)
  agentHandle = await ctx.agents.create({
    sessionId: 'contract-parent',
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  parent = agentHandle.agent
})

after(async () => {
  await agentHandle?.dispose()
  await host?.close()
})

test('official Host loads the plugin, its workspace tool and its session command', async () => {
  const tools = ctx.tools.getAll().map(entry => entry.name)
  assert.ok(tools.includes(WORKSPACE_TOOL), 'workspace tool registered through ctx.tools')
  assert.equal(tools.includes('superagent_probe'), false, 'the T01 probe tool is gone')
  const skills = await ctx.skills.list()
  assert.equal(skills.some(skill => skill.name === 'superagent-probe'), false, 'the T01 probe skill is gone')
  assert.ok(ctx.commands.find(parent, 'superagent-workspace'), 'panel session command registered through ctx.commands')

  const result = await workspaceCall()
  assert.equal(result.isError, false)
  assert.match(result.content.map(block => block.text ?? '').join(''), /Workspace/i)
})

test('an invalid configuration fails the plugin load instead of falling back', async () => {
  await assert.rejects(
    async () => {
      await ctx.plugin(pluginModule, {
        worker: { maxConcurrent: 0 },
        git: { timeoutMs: 120_000, concurrency: 4 },
      })
    },
    /worker\.maxConcurrent/,
  )
  assert.ok(
    ctx.tools.getAll().some(entry => entry.name === WORKSPACE_TOOL),
    'the valid registration from before remains',
  )
})

test('real Agent accepts injected context and enforces a scoped tool restriction', async () => {
  const message = {
    id: 'contract-injected-message',
    role: 'user',
    content: [{ type: 'text', text: 'contract injected context' }],
    source: { kind: 'user' },
  }
  parent.inject(message)
  assert.ok(
    parent.inbox.nextStep.some(entry => entry.id === message.id),
    'agent.inject lands the message in the next-step inbox',
  )

  const release = parent.ctx.tools.restrict({ deny: [WORKSPACE_TOOL] })
  assert.equal(
    parent.ctx.tools.getAll(parent).some(entry => entry.name === WORKSPACE_TOOL),
    false,
    'deny removes the tool from this Agent scope',
  )
  release()
  assert.equal(
    parent.ctx.tools.getAll(parent).some(entry => entry.name === WORKSPACE_TOOL),
    true,
    'disposing the restriction restores the inherited tool',
  )
})

test('a monotonic tool guard denies a real Host tool call', async () => {
  const release = ctx.tools.guard(exec => (
    exec.name === WORKSPACE_TOOL ? 'blocked by contract guard' : undefined
  ))
  try {
    const result = await workspaceCall()
    assert.equal(result.isError, true)
    assert.match(result.content.map(block => block.text ?? '').join(''), /blocked by contract guard/)
  } finally {
    release()
  }
})

test('subagent service passes explicit cwd and output schema to a provider', async () => {
  const childDir = await mkdtemp(join(host.home, 'child-'))
  const seen = []
  const provider = {
    name: 'contract-provider',
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
    inheritsParentContext: false,
    async start(request) {
      seen.push(request)
      return {
        id: randomUUID(),
        result: Promise.resolve({ output: [], structured: { ok: true }, stopReason: 'completed' }),
        async dispose() {},
      }
    },
  }
  const release = ctx.subagents.registerProvider(provider)
  try {
    const activation = await ctx.subagents.startActivation({
      provider: 'contract-provider',
      label: 'contract-child',
      prompt: [{ type: 'text', text: 'contract probe' }],
      parent,
      signal: new AbortController().signal,
      cwd: childDir,
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false,
      },
      delivery: 'caller',
    })
    const result = await activation.result
    assert.equal(seen.length, 1)
    assert.equal(seen[0].cwd, childDir)
    assert.ok(seen[0].outputSchema)
    assert.deepEqual(result.structured, { ok: true })
    await activation.dispose()
  } finally {
    release()
  }
})

test('real spawn starts a fresh child with effective cwd and structured output', async () => {
  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      const wantsStructured = options.tools?.some(tool => tool.name === 'structured_output')
      if (wantsStructured && options.messages.at(-1)?.role !== 'tool') {
        const args = JSON.stringify({ ok: true })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'structured_output', argumentsDelta: args }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: 'call-1', name: 'structured_output', arguments: args },
        }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'final answer' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'final answer' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const releaseAdapter = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
  const childDir = await mkdtemp(join(host.home, 'spawn-child-'))
  const fakeParentHandle = await ctx.agents.create({
    sessionId: 'contract-fake-parent',
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  const fakeParent = fakeParentHandle.agent
  const uniqueParentText = `PARENT-ONLY-${randomUUID()}`
  fakeParent.inject({
    id: 'contract-parent-only',
    role: 'user',
    content: [{ type: 'text', text: uniqueParentText }],
    source: { kind: 'user' },
  })

  let childAgent
  const releaseListener = ctx.on('agent/created', ({ agent }) => {
    if (
      agent.session.header.origin === 'subagent'
      && agent.session.header.parentSession === fakeParent.id
    ) {
      childAgent = agent
    }
    return undefined
  }, { global: true })

  let activation
  try {
    activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'contract-spawn-child',
      prompt: [{ type: 'text', text: 'contract real spawn probe' }],
      parent: fakeParent,
      cwd: childDir,
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false,
      },
      delivery: 'caller',
      signal: AbortSignal.timeout(15_000),
    })
    const result = await activation.result
    assert.deepEqual(result.structured, { ok: true })
    assert.equal(result.stopReason, 'completed')
    assert.ok(childAgent, 'spawn emitted a subagent-origin child Agent')
    assert.equal(childAgent.session.header.parentSession, fakeParent.id)
    assert.equal(childAgent.session.header.delegationDepth, 1)
    assert.equal(ctx.workingDirectory.get(childAgent.session), childDir)

    const childLog = await ctx.sessionQuery.readSession(activation.childId)
    assert.equal(
      JSON.stringify(childLog.events).includes(uniqueParentText),
      false,
      'a fresh spawn child does not inherit the parent conversation',
    )
  } finally {
    await activation?.dispose()
    releaseListener()
    await fakeParentHandle.dispose()
    releaseAdapter()
  }
})

test('the real Host exposes Workspace, workspace control and token metering', async () => {
  assert.ok(ctx.get('workspaceRegistry'), 'official workspace registry is mounted')
  assert.ok(ctx.get('workspaceController'), 'official workspace controller is mounted')
  assert.ok(ctx.get('sessionController'), 'official session controller is mounted')
  assert.ok(ctx.tokenMeter, 'official token meter is mounted')

  const directory = await mkdtemp(join(host.home, 'workspace-'))
  await mkdir(join(directory, 'docs'), { recursive: true })
  const project = await ctx.workspaceRegistry.create(directory, 'Contract Workspace')
  assert.ok(ctx.workspaceRegistry.list().some(row => row.id === project.id))

  const message = {
    id: 'contract-token-message',
    role: 'user',
    content: [{ type: 'text', text: 'contract token meter probe' }],
    source: { kind: 'user' },
  }
  assert.ok(ctx.tokenMeter.estimateMessage(message) > 0)

  const listed = await ctx.sessionController.list({}, new AbortController().signal)
  assert.ok(Array.isArray(listed.items))
})
