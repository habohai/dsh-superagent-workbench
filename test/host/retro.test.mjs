import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool } from './helpers/workspace-fixture.mjs'

const RETRO_TOOL = 'superagent_retro'
const WORKSPACE_TOOL = 'superagent_workspace'
const STATE_DIR = 'dsh-superagent-workbench'

let host
let ctx
let pluginModule
let adapterDispose
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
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
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  handles.push(handle)
  return handle.agent
}

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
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

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

function stateTicket(number, title, execution) {
  return `# ${number}: ${title}

**What to build:** Exercise the Workspace retro ledger.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** ${execution}
**Worker:** none
**Reports:** none
`
}

async function writeFeature(root, feature, tickets) {
  const directory = join(root, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
  for (const ticket of tickets) {
    await writeFile(
      join(directory, `${ticket.number}-task.md`),
      stateTicket(ticket.number, ticket.title, ticket.execution),
      'utf8',
    )
  }
}

async function writeReview(canonical, feature, recordedAt, taskId) {
  const dataDirectory = join(host.home, 'data', STATE_DIR)
  await mkdir(dataDirectory, { recursive: true })
  const reviewsPath = join(dataDirectory, 'reviews.json')
  let reviews = { version: 1, reviews: {} }
  try {
    reviews = JSON.parse(await readFile(reviewsPath, 'utf8'))
  } catch (error) {
    if (!(error && typeof error === 'object' && error.code === 'ENOENT')) throw error
  }
  reviews.reviews[`${canonical}\u0000${feature}`] = {
    workspace: canonical,
    feature,
    reviewer: 'main-controller',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: 'Looks good.',
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: [taskId],
    cycle: 1,
    recordedAt,
    file: `.scratch/${feature}/reviews/main-controller.md`,
    referenceTaskId: taskId,
    requestFingerprint: `fp-${feature}`,
  }
  await writeFile(reviewsPath, `${JSON.stringify(reviews)}\n`, 'utf8')
}

test('superagent_retro reads the real Host ledger, dedupes and finishes', async () => {
  const base = await freshDir('retro-tool')
  const root = join(base, 'retro-workspace')
  const agent = await createBoundLead(base, 'retro-tool-agent', root, 'Retro Tool Workspace')
  const canonical = await realpath(root)
  await writeFeature(root, 'alpha', [{ number: '01', title: 'Done task', execution: 'done' }])
  await writeReview(canonical, 'alpha', '2026-12-20T00:00:00.000Z', 'alpha/01')

  const skill = await ctx.skills.get('workspace-retro')
  assert.ok(skill, 'the workspace-retro skill is registered')
  assert.equal(skill.invocation.modelInvocable, false, 'the model cannot invoke workspace-retro')
  assert.equal(skill.invocation.userInvocable, true, 'the human can invoke /workspace-retro')
  assert.match(skill.content, /at most five candidates/i)

  const before = await callTool(ctx, agent, 'superagent_status', {})
  assert.equal(before.isError, false, before.text)
  assert.equal(before.result.value.retro.lastRetroAt, null)
  assert.equal(before.result.value.retro.doneSince, 1)

  const read = await callTool(ctx, agent, RETRO_TOOL, { action: 'read' })
  assert.equal(read.isError, false, read.text)
  assert.equal(read.result.value.lastRetroAt, null)
  assert.equal(read.result.value.since, null)
  assert.deepEqual(read.result.value.dueFeatures, ['alpha'])
  assert.equal(read.result.value.retro.doneSince, 1)
  assert.deepEqual(read.result.value.candidates, [])

  const byFeature = await callTool(ctx, agent, RETRO_TOOL, { action: 'read', feature: 'alpha' })
  assert.equal(byFeature.isError, false, byFeature.text)
  assert.deepEqual(byFeature.result.value.features.map(entry => entry.feature), ['alpha'])
  const otherFeature = await callTool(ctx, agent, RETRO_TOOL, { action: 'read', feature: 'missing' })
  assert.equal(otherFeature.isError, false, otherFeature.text)
  assert.deepEqual(otherFeature.result.value.features, [])

  const recordArgs = {
    action: 'record',
    fingerprint: 'AGENTS.md#write-scope:missing-file',
    evidence: 'alpha/01 lost the write-scope file',
    landing: 'AGENTS.md write-scope paragraph',
    cost: 'one paragraph',
    instances: ['alpha/01'],
    status: 'accepted',
    reason: 'human accepted the wording',
  }
  const created = await callTool(ctx, agent, RETRO_TOOL, recordArgs)
  assert.equal(created.isError, false, created.text)
  assert.equal(created.result.value.outcome, 'created')
  assert.equal(created.result.value.candidate.id, 'candidate-01')

  const duplicate = await callTool(ctx, agent, RETRO_TOOL, {
    ...recordArgs,
    evidence: 'alpha/01 again',
    status: 'rejected',
    reason: 'changed mind',
  })
  assert.equal(duplicate.isError, false, duplicate.text)
  assert.equal(duplicate.result.value.outcome, 'duplicate')
  assert.equal(duplicate.result.value.recorded, false)
  assert.equal(duplicate.result.value.previous.reason, 'human accepted the wording')

  const reRaised = await callTool(ctx, agent, RETRO_TOOL, {
    ...recordArgs,
    evidence: 'alpha/01 and alpha/03 both lost it',
    instances: ['alpha/01', 'alpha/03'],
    reason: 'a new instance makes it worth landing',
  })
  assert.equal(reRaised.isError, false, reRaised.text)
  assert.equal(reRaised.result.value.outcome, 're-raised')
  assert.equal(reRaised.result.value.candidate.reRaisedFrom, 'candidate-01')
  assert.deepEqual(reRaised.result.value.newInstances, ['alpha/03'])
  assert.equal(reRaised.result.value.previous.status, 'accepted')
  assert.equal(reRaised.result.value.previous.reason, 'human accepted the wording')

  const shown = await callTool(ctx, agent, RETRO_TOOL, { action: 'read', show: true })
  assert.equal(shown.isError, false, shown.text)
  assert.equal(shown.result.value.candidates.length, 2)
  assert.equal(shown.result.value.candidates[1].previous.reason, 'human accepted the wording')

  const all = await callTool(ctx, agent, RETRO_TOOL, { action: 'all', all: true })
  assert.equal(all.isError, true, 'an unknown action is refused')

  const finished = await callTool(ctx, agent, RETRO_TOOL, { action: 'finish' })
  assert.equal(finished.isError, false, finished.text)
  assert.match(finished.result.value.lastRetroAt, /^\d{4}-\d{2}-\d{2}T/u)
  const ledger = JSON.parse(await readFile(
    join(host.home, 'data', STATE_DIR, 'retro.json'),
    'utf8',
  ))
  assert.equal(ledger.lastRetroAt, finished.result.value.lastRetroAt)
  assert.equal(ledger.candidates.length, 2)
  assert.equal(ledger.candidates[0].reason, 'human accepted the wording')

  const afterFinish = await callTool(ctx, agent, 'superagent_status', {})
  assert.equal(afterFinish.isError, false, afterFinish.text)
  assert.equal(afterFinish.result.value.retro.lastRetroAt, finished.result.value.lastRetroAt)
  assert.equal(afterFinish.result.value.retro.doneSince, 0)
  assert.equal(afterFinish.result.value.retro.hint, undefined)

  const reread = await callTool(ctx, agent, RETRO_TOOL, { action: 'read' })
  assert.equal(reread.isError, false, reread.text)
  assert.equal(reread.result.value.since, finished.result.value.lastRetroAt)
  assert.deepEqual(reread.result.value.dueFeatures, [])
})

test('superagent_retro refuses a Session that is not the bound Domain Lead', async () => {
  const base = await freshDir('retro-outsider')
  const root = join(base, 'retro-workspace')
  await createBoundLead(base, 'retro-outsider-lead', root, 'Retro Outsider Workspace')
  const outsider = await newAgent('retro-outsider', root)
  await waitIdle(outsider)
  const denied = await callTool(ctx, outsider, RETRO_TOOL, { action: 'read' })
  assert.equal(denied.isError, true)
  assert.match(denied.text, /not-main-session|Domain Lead/u)

  const workerSkill = await ctx.skills.get('workspace-retro')
  assert.equal(workerSkill?.invocation.userInvocable, true)
})
