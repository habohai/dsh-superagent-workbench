import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { callTool } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import {
  latestNotificationGrantId,
deferred,
  emitReport,
  emitText,
  emitToolCall,
  report,
  integrationWakeGrantId,
  integrationWakeMessagesOf,
  notificationCardOf,
  notificationCardsOf,
  runPlan,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'
import {
  REVIEW_TOOL,
  RUN_TOOL,
  TASK_TOOL,
  createBoundWorkspaceWithRepos,
  ctx,
  host,
  followupUser,
  grantModule,
  lastMessageText,
  lastToolMessageText,
  messageText,
  nextProvider,
  orchestratorModule,
  pathExists,
  registerAdapter,
  runModule,
  waitUntil,
  wakeMessagesOf,
  writeTicket,
} from './helpers/orchestrator-fixture.mjs'


/**
 * The shared fixture mounts the plugin module directly instead of loading the
 * package bundle, so its `cordis.patch.yml` rows are not applied. Install the
 * real preset registry and the real preset declaration from that patch here,
 * exactly as the profile loader would: every Worker and auxiliary reviewer
 * spawn in this file then selects the workbench preset.
 */
before(async () => {
  // node:test runs sibling top-level before hooks concurrently, so wait for
  // the shared fixture hook to finish loading the Host and mounting plugin.
  while (host === undefined || ctx === undefined || orchestratorModule === undefined) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const yaml = await import(pathToFileURL(join(host.install, '..', '..', 'js-yaml', 'dist', 'js-yaml.mjs')).href)
  // The profile loader evaluates `!!js` tags; this test only needs the raw
  // expressions for static assertions and evaluates the platform conditionals
  // before mounting the declaration below.
  const jsTag = new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: data => data })
  const patch = yaml.load(await readFile(join(host.workspace, 'cordis.patch.yml'), 'utf8'), {
    schema: yaml.DEFAULT_SCHEMA.extend([jsTag]),
  })
  const row = patch
    .flatMap(entry => Array.isArray(entry.insert) ? entry.insert : [])
    .find(entry => entry.id === 'preset-superagent-workbench-subagent')
  assert.ok(row, 'the bundle patch declares the workbench child preset')
  // Web/Desktop disable the host-plane coding tool rows and mount them per
  // preset. Each listed plugin owns both the tools and the prompt section that
  // teaches the model to call them; without these rows a Worker sees only the
  // Host's superagent_* tools and answers with raw DSML text instead of calls.
  const providerNames = new Set(row.config.plugins.map(entry => entry.name))
  for (const name of [
    '@deepseek-ai/dsh-tool-bash',
    '@deepseek-ai/dsh-tool-pwsh',
    '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-skill-filesystem',
    '@deepseek-ai/dsh-tool-skill',
  ]) {
    assert.ok(providerNames.has(name), `the workbench preset mounts ${name} for its coding tools and prompt section`)
  }
  row.config.plugins = row.config.plugins.map(entry => {
    const plugin = { ...entry }
    if (typeof plugin.disabled === 'string') {
      plugin.disabled = Boolean(new Function('process', `return (${plugin.disabled})`)(process))
    }
    if (plugin.name === '@deepseek-ai/dsh-skill-filesystem') {
      const { customSkillDirs: _customSkillDirs, ...config } = plugin.config ?? {}
      plugin.config = config
    }
    return plugin
  })
  const { default: Registry } = await import(pathToFileURL(
    join(host.install, '..', 'dsh-agent-preset-registry', 'lib', 'index.js'),
  ).href)
  await ctx.plugin(Registry, {})
  const { default: AgentPreset } = await import(pathToFileURL(
    join(host.install, '..', 'dsh-agent-preset', 'lib', 'index.js'),
  ).href)
  await ctx.plugin(AgentPreset, row.config)
  assert.equal(ctx.get('agentPresets') !== undefined, true, 'the real preset registry serves the Host')
})

/** Host-delivered orchestrator report messages in one Session log. */
function hostOrchestratorReports(agent) {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message'
      && event.data?.source?.kind === 'superagent-orchestrator-report')
    .map(event => {
      const content = event.data?.content
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter(block => block?.type === 'text').map(block => block.text).join('')
          : ''
      return { source: event.data.source, text }
    })
}

test('the orchestrator performs the overall review after the run, refusing findingTasks and close_issues', async () => {
  const provider = nextProvider('review')
  let step = 0
  let handledWakes = 0
  const scripted = scriptedWorker()
  const director = {
    worker: async function* (options) {
      const visible = [...new Set((options.tools ?? []).map(tool => tool.name))].sort()
      assert.deepEqual(visible, ['bash', 'edit', 'read', 'write'],
        'the Worker model-visible tools are exactly its Task Packet allowlist')
      assert.equal(visible.includes('cua_run_code'), false, 'the Worker never sees cua_run_code')
      assert.equal(visible.includes('cua'), false, 'the Worker never sees cua')
      const workerAgent = ctx.agents.get(options.sessionId)
      assert.ok(workerAgent !== undefined, 'the Worker Agent exists while its request is live')
      assert.equal(
        workerAgent.session.header.agentPreset,
        orchestratorModule.WORKBENCH_SUBAGENT_AGENT_PRESET,
        'the Worker is composed under the workbench child preset',
      )
      // A whitelist-external tool registered after the Agent was composed must
      // stay hidden too: the preset's native root allow list is the boundary,
      // not a deny list snapshotted at agent/created.
      const disposeLateTool = ctx.tools.register({
        name: 'cua_run_code',
        description: 'Late whitelist-external registration probe.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
        async execute() { return 'late' },
      })
      try {
        const afterLate = ctx.tools.getAll(workerAgent).map(tool => tool.name)
        assert.equal(afterLate.includes('cua_run_code'), false,
          'a cua_run_code registered after composition is still filtered by the preset allow list')
        assert.deepEqual([...new Set(afterLate)].sort(), ['bash', 'edit', 'read', 'write'])
      } finally {
        disposeLateTool()
      }
      const deniedTool = ctx.tools.checkGuards({ name: 'apply_patch', arguments: {}, agent: workerAgent })
      assert.equal(deniedTool?.info?.code, 'WORKER_TOOL_NOT_ALLOWED',
        'a Task Packet-unassigned tool is still refused by the Worker policy guard')
      const deniedSkill = ctx.tools.checkGuards({
        name: 'skill',
        arguments: { name: 'unlisted-skill' },
        agent: workerAgent,
      })
      assert.equal(deniedSkill?.info?.code, 'WORKER_SKILL_NOT_ALLOWED',
        'a Task Packet-unassigned skill is still refused by the Worker policy guard')
      yield* scripted(options)
    },
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const wakes = wakeMessagesOf(options)
      if (wakes.length > handledWakes) {
        // A finished integration queue request wakes the suspended Session to
        // call superagent_run start again under the SAME grant.
        handledWakes = wakes.length
        const grantId = integrationWakeGrantId(wakes.at(-1))
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (step === 0) {
        step = 1
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      // After enqueueing a queue request the run is persisted as
      // waiting-integration and returns. Wait for the Host wake instead of
      // starting the overall review before the Task is done and integrated.
      if (lastMessageText(options).includes('suspended in waiting-integration')) {
        yield* emitText('waiting for the integration queue')
        return
      }
      if (step === 1) {
        step = 2
        yield* emitToolCall(REVIEW_TOOL, { action: 'status', feature: 'demo' })
        return
      }
      if (step === 2) {
        step = 3
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'findings',
          summary: 'The orchestrator reviewed the completed Task set against the spec.',
          findings: ['The header has no regression test for the widget.'],
        })
        return
      }
      if (step === 3) {
        assert.match(
          messageText(options),
          /Recorded overall review cycle 1|orchestrator-review/u,
          'the orchestrator recorded the overall review',
        )
        step = 4
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'findings',
          summary: 'The orchestrator reviewed the completed Task set against the spec.',
          findings: ['The header has no regression test for the widget.'],
          findingTasks: [{ title: 'Add the missing regression test' }],
        })
        return
      }
      if (step === 4) {
        assert.match(messageText(options), /findingTasks.*definition authority|definition authority.*findingTasks/is,
          'the orchestrator record with findingTasks is refused')
        step = 5
        yield* emitToolCall(REVIEW_TOOL, { action: 'close_issues', feature: 'demo' })
        return
      }
      if (step === 5) {
        assert.match(messageText(options), /close_issues.*external issue state/is,
          'the orchestrator close_issues is refused')
        step = 6
        yield* emitText('orchestrator recorded the overall review')
        return
      }
      yield* emitText('orchestrator review finished')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-review', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')

  const controller = await ensureTestController(ctx, host, provider)
const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
  action: 'delegate',
  workspace,
  feature: 'demo',
  plan: [runPlan('demo', '01')],
})
  assert.equal(delegated.isError, false, delegated.text)
  const orchestratorId = delegated.result.value.orchestrator

  await waitUntil(() => step >= 6, 'the orchestrator to record its overall review')
  await waitUntil(
    () => !orchestratorModule.orchestratorScopes.has(orchestratorId),
    'the orchestrator to finish and release its role',
  )

  const reviewFile = join(workspace, '.scratch', 'demo', 'reviews', 'orchestrator-review.md')
  const recorded = await readFile(reviewFile, 'utf8')
  assert.match(recorded, /Reviewer:\*\* orchestrator-review/u)
  assert.match(recorded, /Verdict:\*\* findings/u)
  assert.ok(recorded.includes('The orchestrator reviewed the completed Task set against the spec.'))
  assert.ok(recorded.includes('The header has no regression test for the widget.'))

  const ticket = await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-build-widget.md'), 'utf8')
  assert.ok(ticket.includes('review:.scratch/demo/reviews/orchestrator-review.md'),
    'the orchestrator review is referenced from the completed Task')
  assert.equal(
    (await readdir(join(workspace, '.scratch', 'demo', 'issues'))).length,
    1,
    'findingTasks and close_issues created or changed nothing',
  )

  const closeout = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(closeout.isError, false, closeout.text)
  assert.equal(closeout.result.value.allDone, true)
  assert.equal(closeout.result.value.review.verdict, 'findings')
  assert.equal(closeout.result.value.review.reviewer, 'orchestrator-review')
  assert.deepEqual(closeout.result.value.review.findingTaskIds, [])
})

test('the orchestrator can dispatch the read-only auxiliary reviewer for the overall review', async () => {
  const provider = nextProvider('review-aux')
  let step = 0
  let reviewerTurns = 0
  let handledWakes = 0
  const scripted = scriptedWorker()
  const director = {
    worker: async function* (options) {
      yield* scripted(options)
    },
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    reviewer: async function* (options) {
      reviewerTurns += 1
      const visible = [...new Set((options.tools ?? []).map(tool => tool.name))].sort()
      assert.deepEqual(visible, ['glob', 'grep', 'read'],
        'the read-only auxiliary reviewer sees exactly the read-only tool allowlist')
      assert.equal(visible.includes('cua_run_code'), false, 'the reviewer never sees cua_run_code')
      assert.equal(visible.includes('cua'), false, 'the reviewer never sees cua')
      const reviewerAgent = ctx.agents.get(options.sessionId)
      assert.ok(reviewerAgent !== undefined, 'the auxiliary reviewer Agent exists while its request is live')
      assert.equal(
        reviewerAgent.session.header.agentPreset,
        orchestratorModule.WORKBENCH_SUBAGENT_AGENT_PRESET,
        'the auxiliary reviewer is composed under the workbench child preset',
      )
      const disposeLateTool = ctx.tools.register({
        name: 'cua_run_code',
        description: 'Late whitelist-external registration probe.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
        async execute() { return 'late' },
      })
      try {
        const afterLate = ctx.tools.getAll(reviewerAgent).map(tool => tool.name)
        assert.equal(afterLate.includes('cua_run_code'), false,
          'a late cua_run_code registration is still filtered for the read-only reviewer')
        assert.deepEqual([...new Set(afterLate)].sort(), ['glob', 'grep', 'read'])
      } finally {
        disposeLateTool()
      }
      const deniedTool = ctx.tools.checkGuards({ name: 'write', arguments: {}, agent: reviewerAgent })
      assert.equal(deniedTool?.info?.code, 'REVIEWER_TOOL_NOT_ALLOWED',
        'a write tool is still refused by the read-only reviewer guard')
      const deniedSkill = ctx.tools.checkGuards({
        name: 'skill',
        arguments: { name: 'unlisted-skill' },
        agent: reviewerAgent,
      })
      assert.equal(deniedSkill?.info?.code, 'REVIEWER_SKILL_NOT_ALLOWED',
        'an unassigned skill is still refused by the read-only reviewer guard')
      assert.match(
        messageText(options),
        /8 skipped \/ 0 passed/,
        'the auxiliary reviewer prompt rejects all-skipped verification evidence',
      )
      assert.match(messageText(options), /not a verification pass/)
      yield* emitReport({
        verdict: 'pass',
        summary: 'The read-only auxiliary review found no issues.',
        findings: [],
      })
    },
    orchestrator: async function* (options) {
      const wakes = wakeMessagesOf(options)
      if (wakes.length > handledWakes) {
        // A finished integration queue request wakes the suspended Session to
        // call superagent_run start again under the SAME grant.
        handledWakes = wakes.length
        const grantId = integrationWakeGrantId(wakes.at(-1))
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (step === 0) {
        step = 1
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      // Wait for the Host wake while the run is suspended in waiting-integration.
      if (lastMessageText(options).includes('suspended in waiting-integration')) {
        yield* emitText('waiting for the integration queue')
        return
      }
      if (step === 1) {
        step = 2
        yield* emitToolCall(REVIEW_TOOL, { action: 'auxiliary', feature: 'demo', reviewer: 'aux-review' })
        return
      }
      if (step === 2) {
        assert.match(messageText(options), /auxiliary review|aux-review/u)
        step = 3
        yield* emitText('orchestrator finished the auxiliary review')
        return
      }
      yield* emitText('orchestrator review finished')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-review-aux', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')

  const controller = await ensureTestController(ctx, host, provider)
const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
  action: 'delegate',
  workspace,
  feature: 'demo',
  plan: [runPlan('demo', '01')],
})
  assert.equal(delegated.isError, false, delegated.text)
  const orchestratorId = delegated.result.value.orchestrator

  await waitUntil(() => step >= 3, 'the orchestrator to dispatch the auxiliary reviewer')
  await waitUntil(
    () => !orchestratorModule.orchestratorScopes.has(orchestratorId),
    'the orchestrator to finish and release its role',
  )
  assert.equal(reviewerTurns, 1, 'exactly one read-only auxiliary reviewer ran')

  const reviewFile = join(workspace, '.scratch', 'demo', 'reviews', 'aux-review.md')
  const recorded = await readFile(reviewFile, 'utf8')
  assert.match(recorded, /Reviewer Kind:\*\* auxiliary-read-only/u)
  assert.match(recorded, /Verdict:\*\* pass/u)

  const closeout = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(closeout.isError, false, closeout.text)
  assert.equal(closeout.result.value.review.reviewer, 'aux-review')
  assert.equal(closeout.result.value.review.reviewerKind, 'auxiliary-read-only')
  assert.equal(closeout.result.value.allDone, true)
  assert.ok(
    closeout.result.value.closeout.nextActions.some(action => action.includes('/workspace-retro')),
    'the status nextActions carry the retro due hint for the done feature',
  )
})

test('the Host refuses completion without a pass overall review and wakes an orchestrator that final-replies right after start', async () => {
  const provider = nextProvider('review-wake')
  const reviewGate = deferred()
  let step = 0
  let handledWakes = 0
  let finalRepliedWithoutReview = false
  let startResultText = ''
  let reviewWakeSeen = false
  let reviewStarted = false
  let reviewRecorded = false
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const messages = options.messages ?? []
      const lastTool = lastToolMessageText(options)
      // The Host now steers the review card into the same turn right after
      // start returns waiting-review. Simulate a model that ignores that
      // prompt and final-replies without reviewing; the Host must fall back
      // to a new-turn review wake.
      if (lastTool.includes('waiting-review') && !finalRepliedWithoutReview) {
        finalRepliedWithoutReview = true
        startResultText = lastTool
        yield* emitText('orchestrator final reply without the overall review')
        return
      }
      const reviewWake = messages.filter(message => notificationCardOf(message)?.k === 'orchestrator-review')
      if (reviewWake.length > 0) {
        reviewWakeSeen = true
        // Hold the prompted review until the test has observed the run is
        // still waiting-review and not complete.
        await reviewGate.promise
        if (!reviewStarted) {
          reviewStarted = true
          yield* emitToolCall(REVIEW_TOOL, { action: 'status', feature: 'demo' })
          return
        }
        if (!reviewRecorded) {
          reviewRecorded = true
          yield* emitToolCall(REVIEW_TOOL, {
            action: 'record',
            feature: 'demo',
            reviewer: 'orchestrator-review',
            verdict: 'pass',
            summary: 'The orchestrator reviewed the completed Task set after the Host prompt.',
          })
          return
        }
        yield* emitText('orchestrator reported after the review')
        return
      }
      // Follow the normal integration wake protocol until the run reaches the
      // review hard check.
      const integrationWakes = integrationWakeMessagesOf(options)
      if (integrationWakes.length > handledWakes) {
        handledWakes = integrationWakes.length
        const grantId = integrationWakeGrantId(integrationWakes.at(-1))
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (lastTool.includes('waiting-integration')) {
        yield* emitText('orchestrator waits for integration')
        return
      }
      if (step === 0) {
        step = 1
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      yield* emitText('orchestrator idle')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-review-wake', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')

  const controller = await ensureTestController(ctx, host, provider)
const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
  action: 'delegate',
  workspace,
  feature: 'demo',
  plan: [runPlan('demo', '01')],
})
  assert.equal(delegated.isError, false, delegated.text)
  const grantId = delegated.result.value.grantId

  await waitUntil(
    () => finalRepliedWithoutReview && reviewWakeSeen,
    'the orchestrator to final-reply and the Host to prompt it for the review',
  )
  assert.match(startResultText, /waiting-review/, 'the start call does not report the run as complete')
  assert.match(startResultText, /not complete/i, 'the start result says the run is not complete')

  // Host logic: while no current pass review exists the persisted run is
  // waiting-review, not completed, and its grant stays valid.
  const waiting = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(waiting?.status, 'waiting-review', 'the run does not count as complete without the review')
  assert.equal(
    await pathExists(join(workspace, '.scratch', 'demo', 'reviews', 'orchestrator-review.md')),
    false,
    'no review was recorded before the Host prompt',
  )
  const grantWhileWaiting = (await new grantModule.RunGrantStore().read()).grants[grantId]
  assert.equal(grantWhileWaiting?.status, 'started', 'the grant stays valid while waiting-review')

  reviewGate.resolve()
  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed'
  }, 'the run to complete after the pass review')
  assert.equal(reviewWakeSeen, true, 'the Host prompted the orchestrator')
  assert.equal(finalRepliedWithoutReview, true, 'the orchestrator had already final-replied once')
  const recorded = await readFile(
    join(workspace, '.scratch', 'demo', 'reviews', 'orchestrator-review.md'),
    'utf8',
  )
  assert.match(recorded, /Verdict:\*\* pass/)
  let revoked
  await waitUntil(async () => {
    revoked = (await new grantModule.RunGrantStore().read()).grants[grantId]
    return revoked?.status === 'revoked'
  }, 'the completed run to revoke the grant')
  assert.equal(revoked?.status, 'revoked')
})

test('a findings overall review marks the run needs-decision and surfaces it in need_you without creating tickets', async () => {
  const provider = nextProvider('review-findings-run')
  let started = false
  let handledWakes = 0
  let reviewRecorded = false
  let reviewWakeSeen = false
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const reviewWake = (options.messages ?? []).filter(message => notificationCardOf(message)?.k === 'orchestrator-review')
      if (reviewWake.length > 0) {
        reviewWakeSeen = true
        if (!reviewRecorded) {
          reviewRecorded = true
          yield* emitToolCall(REVIEW_TOOL, {
            action: 'record',
            feature: 'demo',
            reviewer: 'orchestrator-review',
            verdict: 'findings',
            summary: 'The completed Task set still misses a required regression test.',
            findings: ['The header has no regression test for the widget.'],
          })
          return
        }
        yield* emitText('orchestrator reported the findings')
        return
      }
      const integrationWakes = integrationWakeMessagesOf(options)
      if (integrationWakes.length > handledWakes) {
        handledWakes = integrationWakes.length
        const grantId = integrationWakeGrantId(integrationWakes.at(-1))
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (!started) {
        started = true
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      yield* emitText('orchestrator idle')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-review-findings-run', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')

  const controller = await ensureTestController(ctx, host, provider)
const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
  action: 'delegate',
  workspace,
  feature: 'demo',
  plan: [runPlan('demo', '01')],
})
  assert.equal(delegated.isError, false, delegated.text)
  const grantId = delegated.result.value.grantId

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'needs-decision'
  }, 'the findings review to mark the run needs-decision')
  assert.equal(reviewWakeSeen, true, 'the Host prompted the orchestrator for the review')

  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record?.status, 'needs-decision')
  assert.equal(record?.stopReason, 'review-findings')
  assert.match(record?.stopMessage ?? '', /findings/)

  const reviewFile = join(workspace, '.scratch', 'demo', 'reviews', 'orchestrator-review.md')
  const recorded = await readFile(reviewFile, 'utf8')
  assert.match(recorded, /Verdict:\*\* findings/)
  assert.match(recorded, /The header has no regression test for the widget\./)

  assert.deepEqual(
    (await readdir(join(workspace, '.scratch', 'demo', 'issues'))).sort(),
    ['01-build-widget.md'],
    'review findings without findingTasks create no Task ticket',
  )

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const row = needYou.result.value.tasks.find(task => task.id === 'run-needs-decision:demo')
  assert.ok(row, `need_you surfaces the needs-decision run: ${JSON.stringify(needYou.result.value.tasks)}`)
  assert.equal(row.feature, 'demo')
  assert.equal(row.waitsFor, 'answer')
  assert.match(row.title, /findings|decision/i)

  let revoked
  await waitUntil(async () => {
    revoked = (await new grantModule.RunGrantStore().read()).grants[grantId]
    return revoked?.status === 'revoked'
  }, 'the needs-decision run to revoke the grant')
  assert.equal(revoked?.status, 'revoked')
})

test('a run that stops on a failed Task triggers no overall review and surfaces the failure in need_you', async () => {
  const provider = nextProvider('failed-no-review')
  let started = false
  let handledWakes = 0
  let reviewPrompted = false
  let reviewCalls = 0
  const director = {
    worker: scriptedWorker({
      'demo/01': {
        reports: [report({
          status: 'failed',
          unresolved: ['The widget cannot be built without a missing design asset.'],
        })],
      },
    }),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const text = messageText(options)
      if (notificationCardsOf(options).some(card => card.k === 'orchestrator-review')) reviewPrompted = true
      const integrationWakes = integrationWakeMessagesOf(options)
      if (integrationWakes.length > handledWakes) {
        handledWakes = integrationWakes.length
        const grantId = integrationWakeGrantId(integrationWakes.at(-1))
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (!started) {
        started = true
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(text)?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      yield* emitText('orchestrator reports the failed run')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-failed-no-review', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')

  const controller = await ensureTestController(ctx, host, provider)
const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
  action: 'delegate',
  workspace,
  feature: 'demo',
  plan: [runPlan('demo', '01')],
})
  assert.equal(delegated.isError, false, delegated.text)

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'stopped'
  }, 'the failed Task to stop the run')
  // Give a mistakenly scheduled review prompt a chance to arrive.
  await new Promise(resolve => setTimeout(resolve, 500))

  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record?.status, 'stopped')
  assert.equal(record?.stopReason, 'task-failed')
  assert.match(record?.stopMessage ?? '', /failed/)
  assert.equal(reviewPrompted, false, 'a mid-run failure never prompts for the overall review')
  assert.equal(reviewCalls, 0)
  assert.equal(
    await pathExists(join(workspace, '.scratch', 'demo', 'reviews')),
    false,
    'a mid-run failure records no overall review',
  )

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const row = needYou.result.value.tasks.find(task => task.id === 'demo/01')
  assert.ok(row, `need_you surfaces the failed Task: ${JSON.stringify(needYou.result.value.tasks)}`)
  assert.equal(row.waitsFor, 'blocked')
  assert.equal(row.execution, 'failed')
  assert.equal(
    needYou.result.value.tasks.some(task => String(task.id).startsWith('run-needs-decision:')),
    false,
    'a stopped run is not reported as a needs-decision review run',
  )
})

test('a waiting report records the report without a need_you row or a notification', async () => {
  const provider = nextProvider('waiting-report')
  let started = false
  let handledWakes = 0
  let waitingReportSent = false
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const wakes = wakeMessagesOf(options)
      if (wakes.length > handledWakes) {
        handledWakes = wakes.length
        const grantId = integrationWakeGrantId(wakes.at(-1))
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (!started) {
        started = true
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (lastToolMessageText(options).includes('no-progressable-work')) {
        waitingReportSent = true
        yield* emitText([
          'SUPERAGENT_REPORT waiting',
          'Stop reason: no-progressable-work. demo/02 waits for its Blocked by prerequisite demo/03;',
          'this is a self-healing wait and no human action is required.',
        ].join('\n'))
        return
      }
      yield* emitText('orchestrator awaits the next wake')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-waiting-report', ['repo-a'], provider)
  await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    ticketBody('01', 'Build widget'),
  )
  await writeTicket(
    workspace,
    'demo',
    '02-waiting.md',
    ticketBody('02', 'Waiting for a blocked prerequisite', '03'),
  )
  await writeTicket(
    workspace,
    'demo',
    '03-draft.md',
    ticketBody('03', 'Unfinalised prerequisite').replace('**Execution:** pending', '**Execution:** draft'),
  )
  await writeTestSpec(workspace, 'demo')
  // demo/02 stays waiting on the Blocked by edge to the unfinalised demo/03;
  // it is a self-healing DAG wait, never a person-stage need_you row. A
  // write-scope overlap no longer produces this wait (write-scope-docs/01).

  await followupUser(agent, 'run this feature')
  const controller = await ensureTestController(ctx, host, provider)

  // A batch item is where the Host records a parsed report state.
  await followupUser(controller, '/workspace-dispatch')
  const authorized = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'batch_authorize',
    items: [{ workspace, feature: 'demo' }],
  })
  assert.equal(authorized.isError, false, authorized.text)
  const batchId = authorized.result.value.batch.id
  const opened = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'batch_open',
    batchId,
    items: [{
      workspace,
      feature: 'demo',
      plan: [runPlan('demo', '01'), runPlan('demo', '02')],
    }],
  })
  assert.equal(opened.isError, false, opened.text)
  const openedItem = opened.result.value.batch.items.find(item => item.feature === 'demo')
  assert.equal(openedItem.status, 'started', 'the authorized batch item started its run')
  const grantId = openedItem.grantId
  assert.ok(grantId, 'the started batch item records its grant')

  await waitUntil(
    () => hostOrchestratorReports(controller)
      .some(report => report.source.grantId === grantId && report.source.state === 'waiting'),
    'the Host to deliver and record the waiting report',
  )
  assert.equal(waitingReportSent, true, 'the orchestrator answered a no-progressable-work stop with waiting')
  const delivered = hostOrchestratorReports(controller)
    .find(report => report.source.grantId === grantId && report.source.state === 'waiting')
  assert.ok(delivered)
  const waitingCard = JSON.parse(delivered.text)
  assert.equal(waitingCard.v, 1)
  assert.equal(waitingCard.k, 'orchestrator-report')
  assert.equal(waitingCard.a.st, 'waiting')
  assert.equal(waitingCard.a.ws, workspace, 'the delivered report card carries the authoritative Workspace')
  assert.equal(waitingCard.a.f, 'demo')
  assert.equal(waitingCard.a.g, grantId, 'the delivered report card carries the grant id')
  assert.match(waitingCard.p, /^SUPERAGENT_REPORT waiting/u)
  assert.match(waitingCard.p, /no-progressable-work/u)
  assert.match(waitingCard.n, /self-healing wait/u)

  const status = await callTool(ctx, controller, 'superagent_portfolio', { action: 'batch_status', batchId })
  assert.equal(status.isError, false, status.text)
  const recordedItem = status.result.value.batches
    .find(batch => batch.id === batchId)?.items.find(item => item.feature === 'demo')
  assert.equal(recordedItem?.reportState, 'waiting', 'the controller only records the waiting report on the batch item')
  assert.ok(recordedItem?.reportedAt, 'the report is timestamped')

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.equal(
    needYou.result.value.tasks.some(row => row.feature === 'demo'),
    false,
    `waiting adds no need_you row: ${JSON.stringify(needYou.result.value.tasks)}`,
  )

  let notifications = { pending: [], lastSent: {} }
  try {
    notifications = JSON.parse(await readFile(
      join(host.home, 'data', 'dsh-superagent-workbench', 'notifications.json'),
      'utf8',
    ))
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  assert.deepEqual(notifications.pending ?? [], [], 'waiting produces no notification event')
  assert.equal(
    Object.keys(notifications.lastSent ?? {}).some(key => key.includes('demo')),
    false,
    'waiting is not recorded as a sent notification',
  )
})
