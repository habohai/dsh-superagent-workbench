/**
 * Real Host acceptance for session-host-notifications/01: a Task turning
 * blocked delivers one compact Host notification card to the Workspace Domain
 * Lead through the non-user source and the ordinary Agent inbox.
 *
 * The wake goes through the real `sessionController.resolveAgent` +
 * `Agent.followup` path, the real ticket write and the real computed
 * `need_you` scan. There is no fake Host and no fake scheduler. The source is
 * not `user`, so DSH renders the existing turn-trigger Host notification card
 * instead of a plain user bubble; the model-facing text is one compact JSON
 * card whose long detail stays behind `superagent_repair` `read`.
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
const REPAIR_TOOL = 'superagent_repair'
const NOTIFICATION_SOURCE_KIND = 'superagent-session-notification'
const NOTIFICATION_KIND = 'repair-wake'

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

function eventText(event) {
  const content = event.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block?.type === 'text').map(block => block.text).join('')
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

/** Host notification card messages in one Session's durable log. */
async function notificationCards(sessionId) {
  const snapshot = await ctx.sessionQuery.readSession(sessionId)
  return snapshot.events
    .filter(event => event.type === 'user/message'
      && event.data?.source?.kind === NOTIFICATION_SOURCE_KIND)
    .map(event => ({
      source: event.data.source,
      text: eventText(event),
      card: JSON.parse(eventText(event)),
    }))
}

function wakeCard(text) {
  const card = JSON.parse(text)
  assert.equal(card.v, 1)
  assert.equal(card.k, NOTIFICATION_KIND)
  return card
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
        if (!text.includes('"k":"repair-wake"') || seenWakes.has(text)) continue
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

test('a Task turning blocked delivers one compact Host notification card with a working read pointer', async () => {
  const { workspace, agent } = await createBoundWorkspace('wake')
  const feature = 'demo'
  const ticketPath = join(workspace, '.scratch', feature, 'issues', '01-build-widget.md')
  await mkdir(join(workspace, '.scratch', feature, 'issues'), { recursive: true })
  await writeFile(ticketPath, ticketBody('01', 'Build the widget'), 'utf8')

  // The real Workbench state: the Workspace record's planningSessionId is this
  // Session, so it is the Domain Lead the Host must notify.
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

  await waitFor(() => wakes.length > 0, 'the Domain Lead notification')
  // Give the debounce window and any duplicate delivery a chance to show up.
  await new Promise(resolve => setTimeout(resolve, 700))
  await waitIdle(agent)

  assert.equal(wakes.length, 1, 'exactly one notification for one blocked Task')
  assert.equal(wakes[0].startsWith('{'), true, 'the model-facing text is one compact JSON object')
  assert.equal(wakes[0].includes('SUPERAGENT_REPAIR'), false, 'the old multi-line protocol payload is gone')

  const card = wakeCard(wakes[0])
  assert.equal(card.l, `dl-repair:${workspace}`)
  assert.equal(card.f, '*')
  assert.equal(card.a.ws, workspace)
  assert.deepEqual(card.a.tx, [{ i: 'demo/01', f: 'demo', e: 'blocked', w: 'blocked' }])
  assert.deepEqual(card.a.rq, [])
  assert.equal(card.r.t, REPAIR_TOOL)
  assert.equal(card.r.a, 'read')
  assert.equal(card.r.w, workspace)
  assert.match(card.n, /superagent_repair/u)
  assert.match(card.p, /demo\/01 \(blocked, waiting for blocked\)/u)
  assert.ok(card.p.length <= 160)
  assert.ok(card.c >= card.p.length)
  assert.match(card.ver, /^[0-9a-f]{64}$/u)
  assert.ok(Number.isFinite(Date.parse(card.at)))

  // The durable Session event carries the non-user source: this is what makes
  // the existing DSH turn-trigger render a Host notification card.
  const notifications = await notificationCards(agent.id)
  assert.equal(notifications.length, 1, 'one Host notification card event in the Session log')
  assert.equal(notifications[0].source.kind, NOTIFICATION_SOURCE_KIND)
  assert.notEqual(notifications[0].source.kind, 'user')
  assert.equal(notifications[0].source.form, 'notice')
  assert.equal(notifications[0].source.notification, NOTIFICATION_KIND)
  assert.equal(notifications[0].source.lane, card.l)
  assert.equal(notifications[0].source.version, card.ver)
  assert.equal(typeof notifications[0].source.summary, 'string')
  assert.deepEqual(notifications[0].card, card)

  // The read pointer is an existing tool, not a new one: superagent_repair
  // read returns the live Host state behind the card.
  const read = await callTool(ctx, agent, REPAIR_TOOL, { action: 'read' })
  assert.equal(read.isError, false, read.text)
  assert.match(read.text, /demo\/01/u)
  assert.match(read.text, /blocked/u)

  // The ticket really is blocked on disk; the notification named the persisted state.
  assert.match(await readFile(ticketPath, 'utf8'), /\*\*Execution:\*\* blocked/u)
})

test('a card carries the state read when it is generated, with a recomputable version', async () => {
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
  // reads the projection to build the card. This write fires no event at all:
  // the only wake comes from the earlier blocked signal. The delivered card
  // must carry the live "needs-decision" value, not the event's "blocked".
  const blockedTicket = await readFile(ticketPath, 'utf8')
  assert.match(blockedTicket, /\*\*Execution:\*\* blocked/u)
  await writeFile(
    ticketPath,
    blockedTicket.replace('**Execution:** blocked', '**Execution:** needs-decision'),
    'utf8',
  )

  await waitFor(() => wakes.length > before, 'the Domain Lead notification')
  await new Promise(resolve => setTimeout(resolve, 700))
  await waitIdle(agent)

  const delivered = wakes.slice(before)
  assert.equal(delivered.length, 1, 'exactly one notification for the changed state')
  const card = wakeCard(delivered[0])
  assert.deepEqual(card.a.tx, [{ i: 'demo/01', f: 'demo', e: 'needs-decision', w: 'answer' }])
  assert.deepEqual(card.a.rq, [])
  assert.match(card.p, /demo\/01 \(needs-decision, waiting for answer\)/u)

  const { planningWakeupStateVersion } = await import(
    pathToFileURL(join(host.workspace, 'lib', 'planning-wakeup.js')).href
  )
  assert.equal(card.ver, planningWakeupStateVersion([{
    kind: 'ticket',
    workspace,
    feature,
    task: 'demo/01',
    execution: 'needs-decision',
    waitsFor: 'answer',
  }]))
  assert.ok(Number.isFinite(Date.parse(card.at)), 'the card names when the values were read')

  const notifications = await notificationCards(agent.id)
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].source.kind, NOTIFICATION_SOURCE_KIND)
  assert.equal(notifications[0].source.form, 'notice')

  // Re-reading the ticket confirms the notification named the persisted, live state.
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
  await waitFor(() => wakes.length > before, 'the Domain Lead notification')
  await new Promise(resolve => setTimeout(resolve, 700))
  await waitIdle(agent)
  assert.equal(wakes.length - before, 1)

  // Move away and back to the exact same inventory: the second blocked signal
  // is real, but the inventory did not change, so the same card is not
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
