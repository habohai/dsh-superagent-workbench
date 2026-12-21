import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool } from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const STATUS_TOOL = 'superagent_status'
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

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

function stateTicket(number, title, execution) {
  return `# ${number}: ${title}

**What to build:** Exercise the feature-state projection consumed by the authority options.

**Docs domain:** tasks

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

async function callAuthority(agent, payload) {
  const execution = await ctx.commands.execute(
    agent,
    `/superagent-authority ${JSON.stringify(payload)}`,
    [],
    new AbortController().signal,
  )
  if (execution === undefined) return { ok: false, text: 'command not registered', value: undefined }
  const result = execution.result
  if (result.kind === 'error') return { ok: false, text: result.text, value: undefined }
  let value
  try {
    value = JSON.parse(result.text ?? '')
  } catch {
    value = undefined
  }
  return { ok: true, text: result.text ?? '', value }
}

test('the authority options stage is the same feature-state projection superagent_status returns', async () => {
  const base = await freshDir('authority-options-state')
  const root = join(base, 'workspace')
  const initiator = await newAgent('authority-options-state-agent', base)
  const created = await callTool(ctx, initiator, WORKSPACE_TOOL, {
    action: 'create',
    path: root,
    title: 'Authority Options State Workspace',
  })
  assert.equal(created.isError, false, created.text)
  const agent = ctx.agents.get(created.result.value.workspace.planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  const canonical = await realpath(root)

  // Three projections that differ in stage and in flags:
  // done with a current pass review, all blocked, and ready plus blocked.
  await writeFeature(root, 'done-feature', [
    { number: '01', title: 'Done task', execution: 'done' },
  ])
  await writeFeature(root, 'blocked-feature', [
    { number: '01', title: 'Blocked task', execution: 'blocked' },
  ])
  await writeFeature(root, 'mixed-feature', [
    { number: '01', title: 'Ready task', execution: 'pending' },
    { number: '02', title: 'Blocked task', execution: 'blocked' },
  ])

  // The current pass review the projection reads from FinalReviewStore.
  const data = join(host.home, 'data', STATE_DIR)
  await mkdir(data, { recursive: true })
  await writeFile(
    join(data, 'reviews.json'),
    `${JSON.stringify({
      version: 1,
      reviews: {
        [`${canonical}\u0000done-feature`]: {
          workspace: canonical,
          feature: 'done-feature',
          reviewer: 'main-controller',
          reviewerKind: 'main-controller',
          verdict: 'pass',
          summary: 'Looks good.',
          findings: [],
          findingTaskIds: [],
          reviewedTaskIds: ['done-feature/01'],
          cycle: 1,
          recordedAt: '2026-12-18T00:00:00.000Z',
          file: '.scratch/done-feature/reviews/main-controller.md',
          referenceTaskId: 'done-feature/01',
          requestFingerprint: 'fp',
        },
      },
    })}\n`,
    'utf8',
  )

  const options = await callAuthority(agent, { action: 'options' })
  assert.equal(options.ok, true, options.text)
  const optionRow = options.value.workspaces.find(workspace => workspace.root === canonical)
  assert.ok(optionRow, 'the command lists the bound Workspace')
  assert.deepEqual(
    optionRow.features,
    ['blocked-feature', 'done-feature', 'mixed-feature'],
    'the legacy name list keeps its shape',
  )
  assert.deepEqual(optionRow.featureStates.map(feature => feature.name), optionRow.features)

  const status = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(status.isError, false, status.text)
  const projected = status.result.value
  assert.equal(projected.workspace, canonical)
  assert.deepEqual(
    projected.features.map(feature => feature.stage),
    ['stalled', 'done', 'ready'],
  )

  // One projection, no divergence: for every feature the five option fields
  // are exactly the superagent_status projection values of the same Workspace.
  assert.deepEqual(
    optionRow.featureStates.map((option) => {
      const projectedFeature = projected.features.find(feature => feature.feature === option.name)
      assert.ok(projectedFeature, `superagent_status also projects ${option.name}`)
      assert.deepEqual(
        {
          name: option.name,
          hasSpec: option.hasSpec,
          stage: option.stage,
          flags: option.flags,
          counts: option.counts,
        },
        {
          name: projectedFeature.feature,
          hasSpec: projectedFeature.hasSpec,
          stage: projectedFeature.stage,
          flags: projectedFeature.flags,
          counts: projectedFeature.counts,
        },
        `${option.name} carries the superagent_status projection`,
      )
      return {
        name: option.name,
        hasSpec: option.hasSpec,
        stage: option.stage,
        flags: option.flags,
        counts: option.counts,
      }
    }),
    [
      {
        name: 'blocked-feature',
        hasSpec: true,
        stage: 'stalled',
        flags: ['blocked', 'awaiting-human'],
        counts: { total: 1, done: 0, blocked: 1, ready: 0 },
      },
      {
        name: 'done-feature',
        hasSpec: true,
        stage: 'done',
        flags: [],
        counts: { total: 1, done: 1, blocked: 0, ready: 0 },
      },
      {
        name: 'mixed-feature',
        hasSpec: true,
        stage: 'ready',
        flags: ['blocked', 'awaiting-human'],
        counts: { total: 2, done: 0, blocked: 1, ready: 1 },
      },
    ],
  )
  assert.equal(
    optionRow.featureStates.some(feature => feature.degraded !== undefined),
    false,
    'computed projections carry no degradation reason',
  )

  // The single-feature superagent_status read is the same projection too.
  for (const option of optionRow.featureStates) {
    const one = await callTool(ctx, agent, STATUS_TOOL, { feature: option.name })
    assert.equal(one.isError, false, one.text)
    assert.equal(one.result.value.feature, option.name)
    assert.equal(one.result.value.stage, option.stage)
    assert.deepEqual(one.result.value.flags, option.flags)
    assert.deepEqual(one.result.value.counts, option.counts)
    assert.equal(one.result.value.hasSpec, option.hasSpec)
  }
})

test('the authority options project a non-bound Workspace through the read-only cross-Workspace path', async () => {
  const baseA = await freshDir('authority-options-cross-a')
  const baseB = await freshDir('authority-options-cross-b')
  const rootA = join(baseA, 'workspace')
  const rootB = join(baseB, 'workspace')
  const initiatorA = await newAgent('authority-options-cross-agent-a', baseA)
  const initiatorB = await newAgent('authority-options-cross-agent-b', baseB)

  const createdA = await callTool(ctx, initiatorA, WORKSPACE_TOOL, {
    action: 'create',
    path: rootA,
    title: 'Authority Options Cross Workspace A',
  })
  assert.equal(createdA.isError, false, createdA.text)
  const agentA = ctx.agents.get(createdA.result.value.workspace.planningSessionId)
  assert.ok(agentA, 'the first Domain Lead is live')
  await waitIdle(agentA)
  const createdB = await callTool(ctx, initiatorB, WORKSPACE_TOOL, {
    action: 'create',
    path: rootB,
    title: 'Authority Options Cross Workspace B',
  })
  assert.equal(createdB.isError, false, createdB.text)
  const agentB = ctx.agents.get(createdB.result.value.workspace.planningSessionId)
  assert.ok(agentB, 'the second Domain Lead is live')
  await waitIdle(agentB)
  const canonicalA = await realpath(rootA)
  const canonicalB = await realpath(rootB)
  assert.notEqual(canonicalA, canonicalB, 'two distinct Workspaces are bound to two Domain Leads')

  // The bound Workspace projects `ready`, the other Workspace `stalled`;
  // neither is a spec-less or ticket-less misleading `empty`.
  await writeFeature(rootA, 'bound-feature', [
    { number: '01', title: 'Ready task', execution: 'pending' },
  ])
  await writeFeature(rootB, 'other-feature', [
    { number: '01', title: 'Blocked task', execution: 'blocked' },
  ])

  // agentA is bound to Workspace A only. The human options command still has
  // to project every known Workspace, including the non-bound B.
  const options = await callAuthority(agentA, { action: 'options' })
  assert.equal(options.ok, true, options.text)
  const rowA = options.value.workspaces.find(workspace => workspace.root === canonicalA)
  const rowB = options.value.workspaces.find(workspace => workspace.root === canonicalB)
  assert.ok(rowA, 'the bound Workspace is listed')
  assert.ok(rowB, 'the non-bound Workspace is listed')

  // Behaviour for the bound Workspace is unchanged: the same projection
  // superagent_status returns to its own bound Domain Lead.
  const boundStatus = await callTool(ctx, agentA, STATUS_TOOL, {})
  assert.equal(boundStatus.isError, false, boundStatus.text)
  assert.equal(boundStatus.result.value.workspace, canonicalA)
  assert.deepEqual(
    rowA.featureStates.map(option => ({
      name: option.name,
      hasSpec: option.hasSpec,
      stage: option.stage,
      flags: option.flags,
      counts: option.counts,
    })),
    boundStatus.result.value.features.map(feature => ({
      name: feature.feature,
      hasSpec: feature.hasSpec,
      stage: feature.stage,
      flags: feature.flags,
      counts: feature.counts,
    })),
  )
  assert.equal(
    rowA.featureStates.some(feature => feature.degraded !== undefined),
    false,
    'the bound Workspace projection carries no degradation reason',
  )

  // The non-bound Workspace is a real projection, not a degraded `empty`.
  assert.deepEqual(rowB.features, ['other-feature'])
  assert.deepEqual(rowB.featureStates.map(option => ({
    name: option.name,
    hasSpec: option.hasSpec,
    stage: option.stage,
    flags: option.flags,
    counts: option.counts,
  })), [
    {
      name: 'other-feature',
      hasSpec: true,
      stage: 'stalled',
      flags: ['blocked', 'awaiting-human'],
      counts: { total: 1, done: 0, blocked: 1, ready: 0 },
    },
  ])
  // The same projection carries the one shared schedulability verdict.
  assert.equal(rowB.featureStates[0].schedulability.reason, 'no-ready-ticket')
  assert.equal(
    rowB.featureStates.some(feature => feature.degraded !== undefined),
    false,
    'the non-bound Workspace projection is computed, not degraded',
  )
  assert.notEqual(rowB.featureStates[0].stage, 'empty')

  // It agrees with what the projection returns for B to the Session bound to
  // B: one derivation, whichever Session or Workspace asks for it.
  const projected = await callTool(ctx, agentB, STATUS_TOOL, {})
  assert.equal(projected.isError, false, projected.text)
  assert.equal(projected.result.value.workspace, canonicalB)
  assert.deepEqual(
    rowB.featureStates.map(option => ({
      name: option.name,
      hasSpec: option.hasSpec,
      stage: option.stage,
      flags: option.flags,
      counts: option.counts,
    })),
    projected.result.value.features.map(feature => ({
      name: feature.feature,
      hasSpec: feature.hasSpec,
      stage: feature.stage,
      flags: feature.flags,
      counts: feature.counts,
    })),
  )
})
