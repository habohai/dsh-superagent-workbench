import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callPanel, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'

const DOMAIN_LEAD_PLUGIN_TOOLS = [
  'superagent_workspace',
  'superagent_task',
  'superagent_task_packet',
  'superagent_status',
  'superagent_hygiene',
  'superagent_context',
  'superagent_context_brief',
  'superagent_review',
  'superagent_init',
  'superagent_retro',
  'superagent_notify',
  'superagent_contract_tag',
  'superagent_repair',
  'superagent_git',
  'superagent_repository',
  'superagent_recover',
].sort()
const DOMAIN_LEAD_HIDDEN = ['superagent_portfolio', 'superagent_run', 'superagent_worker']

let host
let ctx
let pluginModule
let adapterDispose
let pluginFiber
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  pluginFiber = await ctx.plugin(pluginModule, pluginModule.Config({}))

  // Binding via the panel can queue a brief handover prompt. A fake model keeps
  // those background turns from failing while this test only inspects tools.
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

async function newAgent(sessionId, cwd) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  handles.push(handle)
  return handle
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

function visiblePluginTools(agent) {
  return ctx.tools.getAll(agent)
    .map(tool => tool.name)
    .filter(name => name.startsWith('superagent_'))
    .sort()
}

function visibleToolNames(agent) {
  return ctx.tools.getAll(agent).map(tool => tool.name)
}

async function callRaw(agent, name, args) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: `role-${Math.random().toString(36).slice(2)}`,
      name,
      arguments: JSON.stringify(args),
    }],
    signal: new AbortController().signal,
    agent,
  })
  const result = batch.results[0].result
  return {
    result,
    text: result.content.map(block => block.text ?? '').join(''),
    isError: result.isError,
  }
}

function errorCode(result) {
  return result.result.error?.info?.code
    ?? /\[([a-z-]+)\]\s*$/u.exec(result.text)?.[1]
}

test('top-level plugin tool visibility follows bind, takeover, release, and reload', async () => {
  const base = await freshDir('role-visibility')
  const workspace = join(base, 'feat-role-visibility')
  await createWorkbenchWorkspace(workspace, { title: 'Role Visibility' })

  const first = await newAgent('role-visibility-first', base)
  const firstId = String(first.agent.id)
  assert.deepEqual(visiblePluginTools(first.agent), [], 'an unbound top-level Session sees no plugin tools')
  assert.ok(visibleToolNames(first.agent).includes('read'), 'native tools stay visible to an ordinary Session')
  const ordinaryDenied = await callRaw(first.agent, 'superagent_workspace', { action: 'list' })
  assert.equal(ordinaryDenied.isError, true)
  assert.equal(errorCode(ordinaryDenied), 'ORDINARY_SESSION_PLUGIN_TOOL_FORBIDDEN')

  const bound = await callPanel(ctx, first.agent, { action: 'enter', path: workspace })
  assert.equal(bound.ok, true, bound.text)
  assert.deepEqual(visiblePluginTools(first.agent), DOMAIN_LEAD_PLUGIN_TOOLS)
  assert.equal(visiblePluginTools(first.agent).length, 16)
  for (const deniedTool of DOMAIN_LEAD_HIDDEN) {
    const denied = await callRaw(first.agent, deniedTool, {})
    assert.equal(denied.isError, true, `${deniedTool} is not callable by a Domain Lead`)
    assert.equal(errorCode(denied), 'DOMAIN_LEAD_TOOL_NOT_ALLOWED')
  }

  // A late plugin registration is still outside both top-level role tables.
  const lateProbe = {
    name: 'superagent_probe_late',
    description: 'late registration probe for the top-level policy',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute() { return 'late' },
  }
  const disposeProbe = ctx.tools.register(lateProbe)
  try {
    assert.equal(visiblePluginTools(first.agent).includes('superagent_probe_late'), false)
    const probeDenied = await callRaw(first.agent, 'superagent_probe_late', {})
    assert.equal(probeDenied.isError, true)
    assert.equal(errorCode(probeDenied), 'DOMAIN_LEAD_TOOL_NOT_ALLOWED')
  } finally {
    disposeProbe()
  }

  // Plugin reload must reapply the durable role to an already-live Session.
  await pluginFiber.dispose()
  pluginFiber = await ctx.plugin(pluginModule, pluginModule.Config({}))
  assert.deepEqual(visiblePluginTools(first.agent), DOMAIN_LEAD_PLUGIN_TOOLS)

  // Session reload with the same id re-derives the role from the binding.
  await first.dispose()
  const restored = await ctx.agents.resume({
    resumeSessionId: firstId,
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  handles.push(restored)
  assert.deepEqual(visiblePluginTools(restored.agent), DOMAIN_LEAD_PLUGIN_TOOLS)

  // Explicit takeover demotes the old Domain Lead and promotes the successor.
  const successor = await newAgent('role-visibility-successor', base)
  assert.deepEqual(visiblePluginTools(successor.agent), [])
  const taken = await callPanel(ctx, successor.agent, { action: 'enter', path: workspace, takeover: true })
  assert.equal(taken.ok, true, taken.text)
  assert.deepEqual(visiblePluginTools(successor.agent), DOMAIN_LEAD_PLUGIN_TOOLS)
  assert.deepEqual(visiblePluginTools(restored.agent), [], 'the replaced Domain Lead becomes ordinary')
  const demoted = await callRaw(restored.agent, 'superagent_status', {})
  assert.equal(demoted.isError, true)
  assert.equal(errorCode(demoted), 'ORDINARY_SESSION_PLUGIN_TOOL_FORBIDDEN')

  const released = await callPanel(ctx, successor.agent, { action: 'release', path: workspace })
  assert.equal(released.ok, true, released.text)
  assert.deepEqual(visiblePluginTools(successor.agent), [], 'release removes all plugin tools from the old Domain Lead')
  assert.ok(visibleToolNames(successor.agent).includes('read'), 'release does not remove native tools')
  const afterRelease = await callRaw(successor.agent, 'superagent_workspace', { action: 'list' })
  assert.equal(afterRelease.isError, true)
  assert.equal(errorCode(afterRelease), 'ORDINARY_SESSION_PLUGIN_TOOL_FORBIDDEN')
})
