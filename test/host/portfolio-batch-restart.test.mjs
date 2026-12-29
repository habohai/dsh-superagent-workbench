import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callPanel, callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import {
  lastUserNotificationCard, latestNotificationGrantId,
  integrationWakeGrantId, integrationWakeMessagesOf, notificationCardOf, notificationCardsOf,
  emitText,
  emitToolCall,
  runPlan,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const RUN_TOOL = 'superagent_run'
const REVIEW_TOOL = 'superagent_review'
const PORTFOLIO_TOOL = 'superagent_portfolio'

const MAX_DEPTH_PATCH = `- id: subagent
  config:
    maxDepth: 2
`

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

function wakeMessagesOf(options) {
  return integrationWakeMessagesOf(options)
}

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

async function waitUntil(predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function seedReadyFeature(workspace, feature) {
  const directory = join(workspace, '.scratch', feature)
  await mkdir(join(directory, 'issues'), { recursive: true })
  await writeFile(join(directory, 'spec.md'), `# ${feature} spec\n\nBuild the widget.\n`, 'utf8')
  await writeFile(
    join(directory, 'issues', '01-build-widget.md'),
    ticketBody('01', 'Build widget'),
    'utf8',
  )
}

test('a persisted batch resumes after a real Host restart and opens its remaining pending item', async () => {
  const firstHost = await openRealHost({ keepHome: true, extraPatch: MAX_DEPTH_PATCH })
  let firstPluginModule
  let sessionId
  let batchId
  let workspace
  let submittedAt
  try {
    const ctx = firstHost.ctx
    firstPluginModule = await import(pathToFileURL(join(firstHost.workspace, 'lib', 'index.js')).href)
    await ctx.plugin(firstPluginModule, firstPluginModule.Config({}))
    const { LlmAdapter } = await import(
      pathToFileURL(join(firstHost.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    class FirstAdapter extends LlmAdapter {
      async *stream(options) {
        if (options.purpose === 'session-title') {
          yield* emitText('title')
          return
        }
        yield* emitText('acknowledged')
      }
    }
    ctx.llm.registerAdapter(['harness-fake'], new FirstAdapter())

    const anchorBase = await mkdtemp(join(firstHost.home, 'restart-anchor-'))
    const handle = await ctx.agents.create({
      sessionId: 'restart-anchor-main',
      meta: { cwd: anchorBase },
      agentOptions: { provider: 'harness-fake', model: 'fake-model' },
    })
    try {
      const ensured = await callPanel(ctx, handle.agent, { action: 'controller-session' })
      assert.equal(ensured.ok, true, ensured.text)
      sessionId = ensured.value.sessionId
      await waitIdle(ctx.agents.get(sessionId))

      const base = await mkdtemp(join(firstHost.home, 'restart-workspace-'))
      workspace = join(base, 'workspace')
      await createWorkbenchWorkspace(workspace, {
        title: 'restart workbench',
        repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/restart' }],
      })
      const { realpath } = await import('node:fs/promises')
      workspace = await realpath(workspace)
      const mainHandle = await ctx.agents.create({
        sessionId: 'restart-main',
        meta: { cwd: base },
        agentOptions: { provider: 'harness-fake', model: 'fake-model' },
      })
      const entered = await callTool(ctx, mainHandle.agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
      assert.equal(entered.isError, false, entered.text)
      await seedReadyFeature(workspace, 'resume')

      const controller = ctx.agents.get(sessionId)
      controller.followup({
        id: 'restart-batch-human',
        role: 'user',
        content: [{ type: 'text', text: '/workspace-dispatch' }],
        source: { kind: 'user' },
      })
      await controller.whenIdle()
      assert.ok(
        controller.session.snapshotEvents().some(event => event.type === 'user/message'
          && event.data.source?.kind === 'skill-invocation'
          && event.data.source?.name === 'workspace-dispatch'),
        'the real Host injected the workspace-dispatch skill for the human invocation',
      )

      const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
        action: 'batch_authorize',
        items: [{ workspace, feature: 'resume' }],
      })
      assert.equal(authorized.isError, false, authorized.text)
      batchId = authorized.result.value.batch.id
      submittedAt = authorized.result.value.batch.items[0].submittedAt
      assert.equal(authorized.result.value.batch.items[0].status, 'pending')

      const stored = JSON.parse(await readFile(
        join(firstHost.home, 'data', 'dsh-superagent-workbench', 'batches.json'),
        'utf8',
      ))
      assert.equal(stored.batches[batchId].items[0].status, 'pending')

      // The durable Session and the Host-owned batch file must survive the restart.
      await ctx.sessionPersistence.flush()
    } finally {
      await handle.dispose()
    }
  } finally {
    await firstHost.close()
  }

  const secondHost = await openRealHost({ home: firstHost.home, extraPatch: MAX_DEPTH_PATCH })
  try {
    const ctx = secondHost.ctx
    const pluginModule = await import(pathToFileURL(join(secondHost.workspace, 'lib', 'index.js')).href)
    await ctx.plugin(pluginModule, pluginModule.Config({}))
    const { LlmAdapter } = await import(
      pathToFileURL(join(secondHost.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    const workerBehaviors = {}
    const worker = scriptedWorker(workerBehaviors)
    const startedGrants = new Set()
    const handledWakes = new Map()
    const reviewedGrants = new Set()
    class SecondAdapter extends LlmAdapter {
      async *stream(options) {
        if (options.purpose === 'session-title') {
          yield* emitText('title')
          return
        }
        const toolNames = (options.tools ?? []).map(tool => tool.name)
        if (/# Task Packet \S+ — /u.test(messageText(options))) {
          yield* worker(options)
          return
        }
        const text = messageText(options)
        if (text.includes('Superagent Run Orchestrator')) {
          const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(text)?.[1]
          assert.ok(grantId, 'the orchestrator prompt names its grant')
          if (lastUserNotificationCard(options)?.k === 'orchestrator-review') {
            if (!reviewedGrants.has(grantId)) {
              reviewedGrants.add(grantId)
              const feature = /Superagent feature "([^"]+)"/u.exec(text)?.[1]
              assert.ok(feature, 'the orchestrator prompt names the feature')
              yield* emitToolCall(REVIEW_TOOL, {
                action: 'record',
                feature,
                reviewer: 'orchestrator-review',
                verdict: 'pass',
                summary: 'The orchestrator reviewed the completed Task set against the spec.',
              })
              return
            }
            yield* emitText('orchestrator recorded the overall review')
            return
          }
          const wakes = wakeMessagesOf(options)
          const handled = handledWakes.get(grantId) ?? 0
          if (wakes.length > handled) {
            // An integration queue result wakes the suspended orchestrator to
            // call superagent_run start again under the SAME grant.
            handledWakes.set(grantId, wakes.length)
            const wakeGrantId = integrationWakeGrantId(wakes.at(-1))
            assert.ok(wakeGrantId, 'the Host wake message names the same run grant')
            assert.equal(wakeGrantId, grantId, 'the wake names this orchestrator\'s grant')
            yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
            return
          }
          if (!startedGrants.has(grantId)) {
            startedGrants.add(grantId)
            yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
            return
          }
          yield* emitText('orchestrator finished')
          return
        }
        yield* emitText('acknowledged')
      }
    }
    ctx.llm.registerAdapter(['harness-fake'], new SecondAdapter())

    // The controller identity/promptedAt is durable: ensure reuses it and sets
    // the process-local controller scope again after the restart.
    const anchor = await ctx.agents.create({
      sessionId: 'restart-anchor-second',
      meta: { cwd: firstHost.home },
      agentOptions: { provider: 'harness-fake', model: 'fake-model' },
    })
    const ensured = await callPanel(ctx, anchor.agent, { action: 'controller-session' })
    assert.equal(ensured.ok, true, ensured.text)
    assert.equal(ensured.value.sessionId, sessionId, 'the one controller Session survives the restart')
    assert.equal(ensured.value.created, false)

    const resumed = await ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: { provider: 'harness-fake', model: 'fake-model' },
    })
    try {
      const status = await callTool(ctx, resumed.agent, PORTFOLIO_TOOL, { action: 'batch_status', batchId })
      assert.equal(status.isError, false, status.text)
      const item = status.result.value.batches[0].items[0]
      assert.equal(item.status, 'pending', 'the pending item is read back from batches.json after the restart')
      assert.equal(item.submittedAt, submittedAt)
      assert.equal(item.workspace, workspace)
      assert.equal(item.feature, 'resume')

      const opened = await callTool(ctx, resumed.agent, PORTFOLIO_TOOL, {
        action: 'batch_open',
        batchId,
        items: [{ workspace, feature: 'resume', plan: [runPlan('resume', '01')] }],
      })
      assert.equal(opened.isError, false, opened.text)
      assert.equal(opened.result.value.batch.items[0].status, 'started')
      assert.ok(opened.result.value.batch.items[0].grantId)

      const { RunGrantStore } = await import(
        pathToFileURL(join(secondHost.workspace, 'lib', 'run-grant.js')).href
      )
      const grants = await new RunGrantStore().read()
      const grant = grants.grants[opened.result.value.batch.items[0].grantId]
      assert.equal(grant.authorizedBy, sessionId)
      assert.equal(grant.workspace, workspace)
      assert.equal(grant.feature, 'resume')

      await waitUntil(async () => {
        const current = await callTool(ctx, resumed.agent, PORTFOLIO_TOOL, { action: 'batch_status', batchId })
        assert.equal(current.isError, false, current.text)
        return current.result.value.batches[0].items[0].status === 'completed'
      }, 'the resumed batch item to complete')

      const final = (await callTool(ctx, resumed.agent, PORTFOLIO_TOOL, { action: 'batch_status', batchId }))
      assert.equal(final.result.value.batches[0].items[0].result, 'completed')
    } finally {
      await resumed.dispose()
      await anchor.dispose()
    }
  } finally {
    await secondHost.close()
  }
})
