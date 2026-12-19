/**
 * Real Host acceptance for planning-repair-channel/02: a Task turning blocked
 * wakes the Workspace planning Session exactly once with a message naming that
 * ticket.
 *
 * The wake goes through the real `sessionController.prompt` path (the same one
 * the Portfolio Controller auto-scheduler uses), through the real ticket write
 * and the real computed `need_you` scan. There is no fake Host and no fake
 * scheduler.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import { emitText, ticketBody } from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'
const WAKE_MARKER = 'SUPERAGENT_REPAIR'
const WAKE_ITEMS_PREFIX = 'SUPERAGENT_REPAIR_ITEMS '
const WAKE_STATE_PREFIX = 'SUPERAGENT_REPAIR_STATE '

let host
let ctx
const handles = []
const wakes = []
const seenWakes = new Set()
let adapterDispose

function messageText(options) {
  return (options.messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
}

async function newAgent(sessionId, cwd) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

async function waitFor(predicate, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function createBoundWorkspace(label) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, { title: `${label} workbench` })
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  const { realpath } = await import('node:fs/promises')
  return { base, workspace: await realpath(workspace), agent }
}

function wakeItems(text) {
  const line = text.split('\n').find(row => row.startsWith(WAKE_ITEMS_PREFIX))
  return line === undefined ? undefined : JSON.parse(line.slice(WAKE_ITEMS_PREFIX.length))
}

function wakeState(text) {
  const line = text.split('\n').find(row => row.startsWith(WAKE_STATE_PREFIX))
  return line === undefined ? undefined : JSON.parse(line.slice(WAKE_STATE_PREFIX.length))
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'session-title') {
        yield* emitText('title')
        return
      }
      // Only a user message is a wake; the system prompt and the appended
      // system reminders are not. The Host appends reminders after the wake, so
      // inspect every user message rather than just the last one, and count a
      // replayed history row only once.
      for (const message of options.messages ?? []) {
        if (message.role !== 'user') continue
        const text = messageText({ messages: [message] })
        if (!text.includes(WAKE_MARKER) || seenWakes.has(text)) continue
        seenWakes.add(text)
        wakes.push(text)
      }
      yield* emitText('acknowledged')
    }
  }
  adapterDispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
})

after(async () => {
  adapterDispose?.()
  for (const handle of handles.reverse()) {
    try {
      await handle.dispose()
    } catch {
      // Best-effort teardown of the test Sessions.
    }
  }
  await host?.close()
})

test('a Task turning blocked wakes the planning Session once with that ticket', async () => {
  const { workspace, agent } = await createBoundWorkspace('wake')
  const feature = 'demo'
  const ticketPath = join(workspace, '.scratch', feature, 'issues', '01-build-widget.md')
  await mkdir(join(workspace, '.scratch', feature, 'issues'), { recursive: true })
  await writeFile(ticketPath, ticketBody('01', 'Build the widget'), 'utf8')

  // The real Workbench state: the Workspace record's planningSessionId is this
  // Session, so it is the planning Session the Host must wake.
  const state = JSON.parse(
    await readFile(join(host.home, 'data', 'dsh-superagent-workbench', 'workspaces.json'), 'utf8'),
  )
  assert.equal(state.workspaces[workspace].planningSessionId, String(agent.id))

  // pending -> running is not a wake source; running -> blocked is.
  const running = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature,
    task: '01',
    state: 'running',
    worker: 'wake-worker',
  })
  assert.equal(running.isError, false, running.text)
  assert.deepEqual(wakes, [], 'a running Task does not wake the planner')

  const blocked = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature,
    task: '01',
    state: 'blocked',
  })
  assert.equal(blocked.isError, false, blocked.text)

  await waitFor(() => wakes.length > 0, 'the planning Session wake')
  // Give the debounce window and any duplicate delivery a chance to show up.
  await new Promise(resolve => setTimeout(resolve, 700))
  await waitIdle(agent)

  assert.equal(wakes.length, 1, 'exactly one wake for one blocked Task')
  const text = wakes[0]
  assert.equal(text.split('\n')[0], WAKE_MARKER, 'the marker is the first line')
  const items = wakeItems(text)
  assert.ok(items, 'the machine-readable item line is present')
  assert.deepEqual(items.map(item => item.task), ['demo/01'])
  assert.deepEqual(items.map(item => item.kind), ['ticket'])
  assert.deepEqual(items.map(item => item.execution), ['blocked'])
  assert.match(text, /1 need_you ticket\(s\)/u)
  assert.match(text, /demo\/01 \(blocked, waiting for blocked\)/u)

  // The ticket really is blocked on disk; the wake named the persisted state.
  assert.match(await readFile(ticketPath, 'utf8'), /\*\*Execution:\*\* blocked/u)
})

test('a wake carries the state read when the message is generated, with a comparable version', async () => {
  const { workspace, agent } = await createBoundWorkspace('wake-fresh')
  const feature = 'demo'
  const ticketPath = join(workspace, '.scratch', feature, 'issues', '01-build-widget.md')
  await mkdir(join(workspace, '.scratch', feature, 'issues'), { recursive: true })
  await writeFile(ticketPath, ticketBody('01', 'Build the widget'), 'utf8')

  const running = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature,
    task: '01',
    state: 'running',
    worker: 'wake-worker',
  })
  assert.equal(running.isError, false, running.text)

  const before = wakes.length
  const blocked = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature,
    task: '01',
    state: 'blocked',
  })
  assert.equal(blocked.isError, false, blocked.text)
  // Change the ticket again inside the 250ms debounce window, before the flush
  // reads the projection to build the message. This write fires no event at
  // all: the only wake comes from the earlier blocked signal. The delivered
  // message must carry the live "needs-decision" value, not the event's
  // "blocked".
  const blockedTicket = await readFile(ticketPath, 'utf8')
  assert.match(blockedTicket, /\*\*Execution:\*\* blocked/u)
  await writeFile(
    ticketPath,
    blockedTicket.replace('**Execution:** blocked', '**Execution:** needs-decision'),
    'utf8',
  )

  await waitFor(() => wakes.length > before, 'the planning Session wake')
  await new Promise(resolve => setTimeout(resolve, 700))
  await waitIdle(agent)

  const delivered = wakes.slice(before)
  assert.equal(delivered.length, 1, 'exactly one wake for the changed state')
  const text = delivered[0]
  const items = wakeItems(text)
  assert.ok(items, 'the machine-readable item line is present')
  assert.deepEqual(items.map(item => item.task), ['demo/01'])
  assert.deepEqual(items.map(item => item.execution), ['needs-decision'])
  assert.deepEqual(items.map(item => item.waitsFor), ['answer'])
  assert.match(text, /demo\/01 \(needs-decision, waiting for answer\)/u)

  const state = wakeState(text)
  assert.ok(state, 'the machine-readable state line is present')
  const { planningWakeupStateVersion } = await import(
    pathToFileURL(join(host.workspace, 'lib', 'planning-wakeup.js')).href
  )
  assert.equal(state.version, planningWakeupStateVersion(items))
  assert.ok(Number.isFinite(Date.parse(state.capturedAt)), 'the state line names when the values were read')

  // Re-reading the ticket confirms the message named the persisted, live state.
  assert.match(await readFile(ticketPath, 'utf8'), /\*\*Execution:\*\* needs-decision/u)
})

test('the same wake inventory is not delivered twice after the state returns to it', async () => {
  const { workspace, agent } = await createBoundWorkspace('wake-idempotent')
  const feature = 'demo'
  const ticketPath = join(workspace, '.scratch', feature, 'issues', '01-build-widget.md')
  await mkdir(join(workspace, '.scratch', feature, 'issues'), { recursive: true })
  await writeFile(ticketPath, ticketBody('01', 'Build the widget'), 'utf8')

  await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature,
    task: '01',
    state: 'running',
    worker: 'wake-worker',
  })
  const before = wakes.length
  const blocked = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature,
    task: '01',
    state: 'blocked',
  })
  assert.equal(blocked.isError, false, blocked.text)
  await waitFor(() => wakes.length > before, 'the planning Session wake')
  await new Promise(resolve => setTimeout(resolve, 700))
  await waitIdle(agent)
  assert.equal(wakes.length - before, 1)

  // Move away and back to the exact same inventory: the second blocked signal
  // is real, but the inventory did not change, so the same wake is not
  // delivered again.
  const running = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature,
    task: '01',
    state: 'running',
    worker: 'wake-worker',
  })
  assert.equal(running.isError, false, running.text)
  const blockedAgain = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature,
    task: '01',
    state: 'blocked',
  })
  assert.equal(blockedAgain.isError, false, blockedAgain.text)
  await new Promise(resolve => setTimeout(resolve, 700))
  await waitIdle(agent)
  assert.equal(wakes.length - before, 1, 'the same unchanged wake is delivered exactly once')
})
