/**
 * Shared real-Host fixture for the orchestrator test files.
 *
 * Each `test/host/orchestrator-*.test.mjs` topic file boots its own real Host
 * through this module's `before` hook; this module also owns the scripted LLM
 * adapters and the helpers shared by every orchestrator topic file. Keep the
 * topic-specific scripts in the topic file; add new shared fixture code here.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before } from 'node:test'
import { openRealHost } from './host.mjs'
import { callTool, createWorkbenchWorkspace } from './workspace-fixture.mjs'
import { emitText, emitToolCall, scriptedWorker, ticketBody } from './workspace-run-script.mjs'

export const WORKSPACE_TOOL = 'superagent_workspace'
export const TASK_TOOL = 'superagent_task'
export const WORKER_TOOL = 'superagent_worker'
export const RUN_TOOL = 'superagent_run'
export const CONTEXT_TOOL = 'superagent_context'
export const PACKET_TOOL = 'superagent_task_packet'
export const REVIEW_TOOL = 'superagent_review'
export const RECOVER_TOOL = 'superagent_recover'
export const INIT_TOOL = 'superagent_init'
export const BRIEF_TOOL = 'superagent_context_brief'

export let host
export let ctx
export let LlmAdapter
export let orchestratorModule
export let grantModule
export let runModule
const handles = []
const disposers = []
let adapterCounter = 0

before(async () => {
  host = await openRealHost({
    // The desktop profile configures the agent-instructions project root
    // markers the same way; the temporary Host must mirror it for a Workspace
    // without a `.git` marker. A profile `- id:` patch replaces the entry's
    // whole `config` object, so the base layer's maxBytes is repeated here.
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
- id: agent-instructions
  config:
    maxBytes: 65536
    projectRootMarkers: ['.git', 'WORKSPACE.md']
`,
  })
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
  orchestratorModule = await import(pathToFileURL(join(host.workspace, 'lib', 'orchestrator.js')).href)
  grantModule = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  runModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href)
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

export async function newAgent(sessionId, cwd, provider, model = 'fake-model') {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider, model },
  })
  handles.push(handle)
  return handle.agent
}

export async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

export async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

export async function createBoundWorkspaceWithRepos(label, slots = ['repo-a'], provider = 'harness-fake', options = {}) {
  const base = options.base ?? await freshDir(label)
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
  const agent = await newAgent(`${label}-main`, base, provider)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), repos, agent }
}

export async function writeTicket(workspace, feature, fileName, content = ticketBody('01', 'Build widget')) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
}

export function nextProvider(label) {
  adapterCounter += 1
  return `orchestrator-${label}-${adapterCounter}`
}

export function messageText(options) {
  return (options.messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
}

export function wakeMessagesOf(options) {
  return (options.messages ?? []).filter(message => message.role === 'user'
    && messageText({ messages: [message] }).includes('integration queue request'))
}

export function lastMessageText(options) {
  const messages = options.messages ?? []
  return messages.length === 0 ? '' : messageText({ messages: [messages.at(-1)] })
}

/** Text of the latest tool result, even when a notice follows it. */
export function lastToolMessageText(options) {
  const messages = options.messages ?? []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'tool') return messageText({ messages: [messages[index]] })
  }
  return ''
}

export function registerAdapter(provider, director) {
  const mainCalls = []
  const orchestratorCalls = []
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'session-title') {
        // The Host's auxiliary title call is not a Session task turn.
        yield* emitText('title')
        return
      }
      const toolNames = (options.tools ?? []).map(tool => tool.name)
      if (toolNames.includes('structured_output')) {
        if (messageText(options).includes('# Read-only auxiliary review') && typeof director.reviewer === 'function') {
          yield* director.reviewer(options)
          return
        }
        yield* director.worker(options)
        return
      }
      const text = messageText(options)
      if (text.includes('Superagent Run Orchestrator')) {
        orchestratorCalls.push(options)
        yield* director.orchestrator(options)
        return
      }
      mainCalls.push(options)
      yield* director.main(options)
    }
  }
  const dispose = ctx.llm.registerAdapter([provider], new ScriptedAdapter())
  disposers.push(dispose)
  return { mainCalls, orchestratorCalls }
}

export async function followupUser(agent, text, skillName = 'workspace-run') {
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

export async function chatUser(agent, text) {
  const before = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').length
  agent.followup({
    id: `user-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
  const after = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message')
  assert.ok(after.length > before, 'the planning Session produced another assistant message')
}

export async function waitUntil(predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

export function errorCode(result) {
  return result.result.error?.info?.code
    ?? /\[([a-z-]+)\]\s*$/u.exec(result.text)?.[1]
}

/**
 * A scripted orchestrator that keeps ONE activation alive for the whole run:
 * after `start` suspends in `waiting-integration` it does not end the turn (as
 * a real model may keep working), so the Host wake message steers the same
 * activation and the run completes there. Its final turn stays open until
 * `finishGate` resolves, which lets a test release the orchestrator scope
 * first — the ordering in which `agent/disposed` drops a terminal scope before
 * `activation.result` settles.
 */
export function sameActivationRunDirector(finishGate) {
  let initialStarted = false
  let handledWakes = 0
  let reviewRecorded = false
  return {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const messages = options.messages ?? []
      const wakeMessages = messages.filter(message => message.role === 'user'
        && messageText({ messages: [message] }).includes('integration queue request'))
      if (wakeMessages.length > handledWakes) {
        handledWakes = wakeMessages.length
        const grantId = /"grantId": "([^"]+)"/u.exec(messageText({ messages: [wakeMessages.at(-1)] }))?.[1]
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (!initialStarted) {
        initialStarted = true
        const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      const last = messages.at(-1)
      const lastText = last === undefined ? '' : messageText({ messages: [last] })
      if (last?.role === 'tool' && lastText.includes('suspended in waiting-integration')) {
        // Stay in the same activation while integration finishes so the wake
        // arrives as a steering message instead of a cold resume.
        await new Promise(resolve => setTimeout(resolve, 1500))
        yield* emitText('orchestrator still waiting for integration')
        return
      }
      if (!reviewRecorded && lastToolMessageText(options).includes('waiting-review')) {
        reviewRecorded = true
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'pass',
          summary: 'The orchestrator reviewed the completed Task set against the spec.',
        })
        return
      }
      if (last?.role === 'tool' && lastText.includes('finished: completed')) {
        await finishGate.promise
        yield* emitText(reviewRecorded
          ? 'SUPERAGENT_REPORT completed\nThe overall review verdict is pass.'
          : 'orchestrator finished')
        return
      }
      yield* emitText(reviewRecorded
        ? 'SUPERAGENT_REPORT completed\nThe overall review verdict is pass.'
        : 'orchestrator idle')
    },
  }
}
