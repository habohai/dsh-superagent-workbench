/**
 * Real Host acceptance for the Domain-Lead-only delivery-summary entry
 * (human-friendly-notifications/04).
 *
 * The delivery notification is exactly three lines: what was delivered, the
 * result (the overall review passed) and whether a human must act. The first
 * line is the Domain Lead's own sentence, persisted through
 * `superagent_workspace` `set-delivery-summary`; the Host never writes it, never
 * summarizes tickets and never calls a model. Without that record a passing
 * review produces no delivery event at all, so no fallback message can leak an
 * internal directory name, a ticket id or a statistic.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { openRealHost } from './helpers/host.mjs'
import { callPanel, callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'

const TOOL = 'superagent_workspace'
const FEATURE = 'demo'
const TITLE = '登录改造已完成'
const SUMMARY = '新的登录流程已经上线，旧入口仍然可用。'

let host
let ctx
let modules
const handles = []

before(async () => {
  host = await openRealHost({ bundle: true })
  ctx = host.ctx
  modules = {
    delivery: await import(pathToFileURL(join(host.workspace, 'lib', 'delivery-notes.js')).href),
    events: await import(pathToFileURL(join(host.workspace, 'lib', 'notification-events.js')).href),
    render: await import(pathToFileURL(join(host.workspace, 'lib', 'notification-render.js')).href),
  }
  // import / create bind a fresh Domain Lead and queue its handover prompt; the
  // profile's fake model must answer so the Session settles.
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
  host.adapterDispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
})

after(async () => {
  host?.adapterDispose?.()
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
  return handle.agent
}

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return agent
}

/** Create one Workbench Workspace through `import`, which binds its Domain Lead. */
async function boundWorkspace(label) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, { title: `Delivery ${label}`, v2: true })
  const importer = await newAgent(`${label}-importer`, base)
  const imported = await callTool(ctx, importer, TOOL, { action: 'import', path: workspace })
  assert.equal(imported.isError, false, imported.text)
  const listed = await callPanel(ctx, importer, { action: 'list' })
  assert.equal(listed.ok, true, listed.text)
  const root = await realpath(workspace)
  const record = listed.value.workspaces.find(row => row.root === root)
  assert.ok(record?.planningSessionId, 'import binds a Domain Lead')
  const lead = ctx.agents.get(record.planningSessionId)
  assert.ok(lead, 'the bound Domain Lead Session is live')
  await waitIdle(lead)
  return { workspace: root, lead, importer }
}

/** The persisted record read through the plugin's own store (the observer's read path). */
async function storedSummary(workspace) {
  const store = new modules.delivery.DeliverySummaryStore()
  return await store.get({ workspace, feature: FEATURE })
}

test('the bound Domain Lead writes the delivery title and summary, and a rewrite updates it in place', async () => {
  const { workspace, lead } = await boundWorkspace('delivery-write')
  const file = dshPath('data', 'dsh-superagent-workbench', 'delivery-summaries.json')
  assert.equal(file.endsWith('delivery-summaries.json'), true)

  const first = await callTool(ctx, lead, TOOL, {
    action: 'set-delivery-summary',
    feature: FEATURE,
    title: TITLE,
    summary: SUMMARY,
  })
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.deliverySummary.title, TITLE)
  assert.equal(first.result.value.deliverySummary.summary, SUMMARY)
  assert.equal(first.result.value.deliverySummary.by, String(lead.session.header.id))
  assert.match(first.text, /Recorded the delivery summary/u)
  assert.match(first.text, /no model summary is generated/u)

  const persisted = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(persisted.version, 1)
  const record = Object.values(persisted.summaries)[0]
  assert.equal(record.workspace, workspace)
  assert.equal(record.feature, FEATURE)
  assert.equal(record.title, TITLE)
  assert.equal(record.summary, SUMMARY)
  assert.equal(record.by, String(lead.session.header.id))
  assert.deepEqual(await storedSummary(workspace), record, 'the observer read path sees the same record')

  const rewritten = await callTool(ctx, lead, TOOL, {
    action: 'set-delivery-summary',
    feature: FEATURE,
    title: '登录改造与回滚都已完成',
    summary: '登录改造上线，旧入口仍可用，回滚路径也验证通过。',
  })
  assert.equal(rewritten.isError, false, rewritten.text)
  const after = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(Object.keys(after.summaries).length, 1, 'a rewrite keeps one record per workspace and feature')
  const updated = Object.values(after.summaries)[0]
  assert.equal(updated.title, '登录改造与回滚都已完成')
  assert.equal(updated.createdAt, record.createdAt)
  assert.notEqual(updated.updatedAt, undefined)
})

test('only the bound Domain Lead can write it; every other Session is refused without a write', async () => {
  const { workspace } = await boundWorkspace('delivery-refused')
  // A Session whose working directory is the Workspace but which is not the
  // bound Domain Lead is refused; the write path never falls back to it.
  const intruder = await newAgent('delivery-intruder', workspace)
  const refused = await callTool(ctx, intruder, TOOL, {
    action: 'set-delivery-summary',
    feature: FEATURE,
    title: TITLE,
    summary: SUMMARY,
  })
  assert.equal(refused.isError, true, 'another Session in the Workspace is not the Domain Lead')
  assert.match(refused.text, /not-main-session/u)
  assert.equal(await storedSummary(workspace), undefined, 'a refused write persists nothing')

  assert.equal(await storedSummary(workspace), undefined)
})

test('a passing review without the written record produces no delivery event; with it, exactly the three lines', async () => {
  const { workspace, lead } = await boundWorkspace('delivery-event')
  const observation = {
    workspace,
    feature: FEATURE,
    tickets: [{ id: '01-first', execution: 'done' }],
    review: { verdict: 'pass', cycle: 3, reviewedTaskIds: ['01-first'] },
  }
  assert.deepEqual(modules.events.detectNotificationEvents(observation), [],
    'no fallback message may be invented from the feature directory or a ticket')

  const written = await callTool(ctx, lead, TOOL, {
    action: 'set-delivery-summary',
    feature: FEATURE,
    title: TITLE,
    summary: SUMMARY,
  })
  assert.equal(written.isError, false, written.text)

  const events = modules.events.detectNotificationEvents({
    ...observation,
    deliverySummary: { title: TITLE, summary: SUMMARY },
  })
  assert.deepEqual(events.map(event => event.kind), ['run.completed'])
  assert.deepEqual(events[0].tickets, [], 'the delivery event carries no ticket fact')

  const text = modules.render.renderNotification(events[0], 'zh')
  assert.equal(text, [
    `## ${TITLE}`,
    '',
    `**交付了什么：** ${SUMMARY}`,
    '**结果如何：** 整体验收通过。',
    '**是否需要人操作：** 无需处理。',
    '',
  ].join('\n'))
  assert.equal(text.includes(FEATURE), false, 'the internal feature directory never appears')
  assert.equal(text.includes('01-first'), false, 'no ticket id appears')
})
