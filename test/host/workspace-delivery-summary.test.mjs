/**
 * Real Host acceptance for the Domain-Lead-only delivery-summary entry
 * (human-friendly-notifications/04).
 *
 * The delivery notification is exactly two plain-text lines: `已交付：<title>`
 * (en: `Delivered: <title>`) and the Domain Lead's own one-sentence summary
 * verbatim. Both values are persisted through `superagent_workspace`
 * `set-delivery-summary`; the Host never writes them, never summarizes tickets,
 * never adds fixed result/action labels and never calls a model. Without that
 * record a passing review produces no delivery event at all, so no fallback
 * message can leak an internal directory name, a ticket id or a statistic.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { openRealHost } from './helpers/host.mjs'
import { callPanel, callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import { waitFor } from './helpers/workspace-run-script.mjs'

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
    observer: await import(pathToFileURL(join(host.workspace, 'lib', 'notification-observer.js')).href),
    render: await import(pathToFileURL(join(host.workspace, 'lib', 'notification-render.js')).href),
    card: await import(pathToFileURL(join(host.workspace, 'lib', 'notification-card.js')).href),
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
  assert.match(refused.text, /ordinary unbound Session|tool-only/u)
  assert.equal(await storedSummary(workspace), undefined, 'a refused write persists nothing')

  assert.equal(await storedSummary(workspace), undefined)
})

test('a passing review without the written record produces no delivery event; with it, exactly two plain-text lines and never a display card', async () => {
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
  assert.equal(text, `已交付：${TITLE}\n${SUMMARY}`)
  assert.equal(text.split('\n').length, 2, 'exactly two lines: 已交付 + written title, then the written summary verbatim')
  assert.equal(text.split('\n')[0], `已交付：${TITLE}`)
  assert.equal(text.split('\n')[1], SUMMARY)
  assert.equal(text.endsWith('\n'), false, 'no trailing newline or blank third line')
  assert.doesNotMatch(text, /^#|\*\*|交付了什么|结果如何|是否需要人操作|整体验收通过|无需处理|"schema"|"tag"|button|behaviors|actionId/u,
    'no heading, bold three fixed labels, placeholder, card JSON, button or action')
  assert.equal(modules.render.renderNotification(events[0], 'en'), `Delivered: ${TITLE}\n${SUMMARY}`,
    'English keeps the same two-line structure: delivered prefix + written title, then the written summary verbatim')
  assert.equal(text.includes(FEATURE), false, 'the internal feature directory never appears')
  assert.equal(text.includes('01-first'), false, 'no ticket id appears')

  // notification-experience/03: a completed delivery is never a display-only
  // or interactive card; only the two-line text renderer accepts it.
  assert.equal(modules.card.isDisplayOnlyCardEvent(events[0]), false,
    'run.completed is no longer on the button-less display-card path')
  for (const language of ['zh', 'en']) {
    assert.throws(() => modules.card.renderDisplayOnlyCard(events[0], language), /not rendered as a display-only card/u,
      `${language}: the delivery cannot be rendered as a Card 2.0`)
    assert.throws(() => modules.card.renderDisplayCard(events[0], language), /not rendered as a display-only card/u)
  }
})

test('a successful write triggers exactly one observation of that feature; a refused write triggers none', async () => {
  const { workspace, lead } = await boundWorkspace('delivery-trigger')
  // The observer reads the feature's Task projection, so give the fixture a real
  // (still empty) feature directory instead of its feature-not-found path.
  await mkdir(join(workspace, '.scratch', FEATURE, 'issues'), { recursive: true })
  const observer = ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
  assert.ok(observer, 'the plugin installs the notification observer')
  const observations = []
  const rawObserve = observer.observe
  observer.observe = function (observedWorkspace, observedFeature) {
    const result = rawObserve.call(this, observedWorkspace, observedFeature)
    observations.push({ workspace: observedWorkspace, feature: observedFeature, result })
    return result
  }
  try {
    // A refused write never reaches the upsert, so it must not observe either.
    const intruder = await newAgent('delivery-trigger-intruder', workspace)
    const refused = await callTool(ctx, intruder, TOOL, {
      action: 'set-delivery-summary',
      feature: FEATURE,
      title: TITLE,
      summary: SUMMARY,
    })
    assert.equal(refused.isError, true, 'another Session in the Workspace is still refused')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(observations.length, 0)
    assert.equal(await storedSummary(workspace), undefined)

    const first = await callTool(ctx, lead, TOOL, {
      action: 'set-delivery-summary',
      feature: FEATURE,
      title: TITLE,
      summary: SUMMARY,
    })
    assert.equal(first.isError, false, first.text)
    await waitFor(() => observations.length === 1, 'the successful summary write to re-observe its feature')
    assert.deepEqual(
      { workspace: observations[0].workspace, feature: observations[0].feature },
      { workspace, feature: FEATURE },
      'the observation names the workspace and the feature the summary was written for',
    )
    const firstObservation = await observations[0].result
    assert.equal(firstObservation.error, undefined, 'the installed observer ran its normal path')

    // Every successful write triggers exactly one observation. Re-writing the
    // same summary is the same state version, so the existing policy dedupe is
    // the thing that decides not to send it again (covered in
    // progress-notify.test.mjs against the real sender).
    const repeated = await callTool(ctx, lead, TOOL, {
      action: 'set-delivery-summary',
      feature: FEATURE,
      title: TITLE,
      summary: SUMMARY,
    })
    assert.equal(repeated.isError, false, repeated.text)
    await waitFor(() => observations.length === 2, 'the repeated summary write to re-observe its feature once')
    assert.deepEqual(
      { workspace: observations[1].workspace, feature: observations[1].feature },
      { workspace, feature: FEATURE },
    )
    assert.equal((await observations[1].result).error, undefined)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(observations.length, 2, 'one observation per successful write, no more')
  } finally {
    observer.observe = rawObserve
  }
})
