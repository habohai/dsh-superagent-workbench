/**
 * Real Host acceptance for environment-panel/14: the waiting-review gate
 * prompts the orchestrator inside the same turn of the same `superagent_run
 * start` call, so the model records the overall review without a Host wake
 * ("completed" flash) in between.
 *
 * The legacy waiting-review wake is only a fallback for an orchestrator that
 * ends its turn without reviewing; it must not prompt again for a run that
 * was already woken.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { callTool } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import {
  latestNotificationGrantId,
emitText,
  emitToolCall,
  runPlan,
  scriptedWorker,
} from './helpers/workspace-run-script.mjs'
import {
  REVIEW_TOOL,
  RUN_TOOL,
  createBoundWorkspaceWithRepos,
  ctx,
  host,
  followupUser,
  messageText,
  nextProvider,
  grantModule,
  orchestratorModule,
  registerAdapter,
  runModule,
  waitUntil,
  writeTicket,
} from './helpers/orchestrator-fixture.mjs'

/** The compact waiting-review notification cards the orchestrator received, oldest first. */
function reviewCards(options) {
  return (options.messages ?? [])
    .filter(message => message.role === 'user')
    .map(message => {
      const text = messageText({ messages: [message] })
      const start = text.lastIndexOf('{"v":1')
      if (start < 0) return undefined
      try {
        return JSON.parse(text.slice(start).trim())
      } catch {
        return undefined
      }
    })
    .filter(card => card?.k === 'orchestrator-review')
}

/** Count the same-turn review prompt cards. */
function sameTurnReviewPrompts(options) {
  return reviewCards(options).filter(card => card.n.includes('in this same turn')).length
}

/** Count the post-turn fallback wake cards (the same review asked again). */
function legacyReviewWakes(options) {
  return reviewCards(options).filter(card => !card.n.includes('in this same turn')).length
}

/** Turn starts recorded in the orchestrator's own Session. */
function turnStarts(orchestratorId) {
  const agent = ctx.agents.get(orchestratorId)
  assert.ok(agent, 'the orchestrator Session is live')
  return agent.session.snapshotEvents().filter(event => event.type === 'turn/start').length
}

test('the waiting-review prompt lands in the same turn and a pass review completes the run', async () => {
  const provider = nextProvider('review-same-turn')
  let orchestratorId
  let step = 0
  let sawLegacyWake = false
  let turnStartsAtReview = -1
  let promptsAtReview = -1
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      sawLegacyWake ||= legacyReviewWakes(options) > 0
      if (step === 0) {
        step = 1
        // The first activation delivers the role and report contract once, so
        // the same-turn review prompt below only has to ask for the review.
        const activation = messageText(options)
        const contract = orchestratorModule.orchestratorRoleContract({ workspace, feature: 'demo' })
        assert.equal(activation.split(contract).length - 1, 1, 'the first activation delivers the contract exactly once')
        assert.equal(activation.includes('SUPERAGENT_REPORT completed'), true)
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(activation)?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (step === 1) {
        step = 2
        // The start call returned waiting-review. The Host's review prompt is
        // already in this turn: no SUPERAGENT_REVIEW_REQUIRED wake was sent and
        // the Session is still in its first, open turn.
        assert.equal(sameTurnReviewPrompts(options), 1, 'the same-turn review prompt is in the message history')
        assert.equal(legacyReviewWakes(options), 0, 'the post-turn fallback wake was not sent')
        const card = reviewCards(options).at(-1)
        assert.ok(card, 'the same-turn review prompt is one compact Host notification card')
        assert.equal(card.v, 1)
        assert.equal(card.f, 'demo')
        assert.deepEqual(card.a.tx, ['demo/01'], 'the card names the finalised Task set')
        assert.deepEqual(card.r, { t: 'superagent_review', a: 'status', w: workspace, f: 'demo' })
        assert.match(card.n, /Perform the overall review now, in this same turn/u)
        assert.match(card.n, /Call superagent_review action "status"/u)
        assert.match(card.p, /no current pass overall review/u)
        assert.equal(JSON.stringify(card).includes('You are the run orchestrator'), false,
          'the review card does not repeat the role contract')
        assert.equal(JSON.stringify(card).includes('SUPERAGENT_REPORT completed'), false,
          'the review card does not repeat the report contract')
        turnStartsAtReview = turnStarts(orchestratorId)
        promptsAtReview = sameTurnReviewPrompts(options)
        assert.equal(turnStartsAtReview, 1, 'the review prompt is consumed in the same Session turn')
        yield* emitToolCall(REVIEW_TOOL, { action: 'status', feature: 'demo' })
        return
      }
      if (step === 2) {
        step = 3
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'pass',
          summary: 'The orchestrator reviewed the completed Task set in the same turn.',
        })
        return
      }
      if (step === 3) {
        step = 4
        assert.match(messageText(options), /Recorded overall review cycle 1|orchestrator-review/u)
        yield* emitText('SUPERAGENT_REPORT completed\nThe overall review verdict is pass.')
        return
      }
      yield* emitText('SUPERAGENT_REPORT completed\nThe overall review verdict is pass.')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('review-same-turn', ['repo-a'], provider)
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
  orchestratorId = delegated.result.value.orchestrator
  const grantId = delegated.result.value.grantId

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed'
  }, 'the run to complete after the same-turn pass review')
  await waitUntil(() => step === 4, 'the orchestrator to finish its report')
  await waitUntil(
    () => !orchestratorModule.orchestratorScopes.has(orchestratorId),
    'the orchestrator scope to be released after the terminal run',
  )

  assert.equal(turnStartsAtReview, 1, 'the whole review happened in the start turn')
  assert.equal(promptsAtReview, 1, 'exactly one same-turn review prompt was delivered')
  assert.equal(sawLegacyWake, false, 'the old waiting-review wake was not needed and not sent')

  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record?.status, 'completed')
  const reviewFile = join(workspace, '.scratch', 'demo', 'reviews', 'orchestrator-review.md')
  assert.match(await readFile(reviewFile, 'utf8'), /Verdict:\*\* pass/u)
  let grant
  await waitUntil(async () => {
    grant = (await new grantModule.RunGrantStore().read()).grants[grantId]
    return grant?.status === 'revoked'
  }, 'the completed run to revoke the grant')
  assert.equal(grant?.status, 'revoked')
})

test('a findings overall review recorded in the same turn marks the run needs-decision', async () => {
  const provider = nextProvider('review-same-turn-findings')
  let step = 0
  let sawLegacyWake = false
  let turnStartsAtReview = -1
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      sawLegacyWake ||= legacyReviewWakes(options) > 0
      if (step === 0) {
        step = 1
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId)
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (step === 1) {
        step = 2
        assert.equal(sameTurnReviewPrompts(options), 1)
        assert.equal(legacyReviewWakes(options), 0, 'the findings review did not wait for a Host wake')
        turnStartsAtReview = turnStarts(delegatedOrchestratorId)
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
          summary: 'The completed Task set still misses a required regression test.',
          findings: ['The header has no regression test for the widget.'],
        })
        return
      }
      if (step === 3) {
        step = 4
        yield* emitText('SUPERAGENT_REPORT need-human\nThe overall review recorded findings.')
        return
      }
      yield* emitText('SUPERAGENT_REPORT need-human\nThe overall review recorded findings.')
    },
  }
  let delegatedOrchestratorId
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('review-same-turn-findings', ['repo-a'], provider)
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
  delegatedOrchestratorId = delegated.result.value.orchestrator

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'needs-decision'
  }, 'the findings review to mark the run needs-decision')
  await waitUntil(() => step === 4, 'the orchestrator to finish its report')

  assert.equal(turnStartsAtReview, 1, 'the findings review happened in the start turn')
  assert.equal(sawLegacyWake, false, 'the findings review did not need a Host wake')
  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record?.status, 'needs-decision')
  assert.equal(record?.stopReason, 'review-findings')
  assert.match(record?.stopMessage ?? '', /findings/u)
  const reviewFile = join(workspace, '.scratch', 'demo', 'reviews', 'orchestrator-review.md')
  assert.match(await readFile(reviewFile, 'utf8'), /Verdict:\*\* findings/u)
})

test('a turn that ends without the review is woken once, and the already-woken start does not prompt again', async () => {
  const provider = nextProvider('review-same-turn-already-woken')
  let step = 0
  let legacyWakesSeen = 0
  let promptsSeen = 0
  let resumeResultText = ''
  let turnStartsAfterWake = -1
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      legacyWakesSeen = Math.max(legacyWakesSeen, legacyReviewWakes(options))
      promptsSeen = Math.max(promptsSeen, sameTurnReviewPrompts(options))
      const lastTool = [...(options.messages ?? [])].reverse().find(message => message.role === 'tool')
      const lastToolText = lastTool === undefined ? '' : messageText({ messages: [lastTool] })
      if (step === 0) {
        step = 1
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId)
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (step === 1) {
        // The same-turn prompt is present, but this orchestrator ignores it
        // and ends its turn without recording the review.
        step = 2
        assert.equal(sameTurnReviewPrompts(options), 1)
        assert.equal(legacyReviewWakes(options), 0)
        yield* emitText('orchestrator ignored the same-turn review prompt')
        return
      }
      if (step === 2) {
        // The turn ended, so the Host's legacy wake opens a new turn. Instead
        // of reviewing this already-woken orchestrator resumes with start.
        step = 3
        assert.equal(legacyReviewWakes(options), 1, 'the Host sent exactly one post-turn review wake card')
        assert.equal(sameTurnReviewPrompts(options), 1, 'no second same-turn prompt was sent')
        turnStartsAfterWake = turnStarts(delegatedOrchestratorId)
        const grantId = reviewCards(options).at(-1)?.a?.g
          ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId)
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (step === 3) {
        // The resumed start reaches waiting-review again. The run was already
        // woken, so the Host must not prompt it a second time.
        step = 4
        resumeResultText = lastToolText
        assert.equal(legacyReviewWakes(options), 1, 'an already-woken run is not woken again')
        assert.equal(sameTurnReviewPrompts(options), 1, 'an already-woken run is not prompted again')
        assert.match(lastToolText, /already prompted the run orchestrator/u)
        yield* emitToolCall(REVIEW_TOOL, { action: 'status', feature: 'demo' })
        return
      }
      if (step === 4) {
        step = 5
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'pass',
          summary: 'The orchestrator reviewed the completed Task set after the fallback wake.',
        })
        return
      }
      yield* emitText('SUPERAGENT_REPORT completed\nThe overall review verdict is pass.')
    },
  }
  let delegatedOrchestratorId
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('review-same-turn-already-woken', ['repo-a'], provider)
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
  delegatedOrchestratorId = delegated.result.value.orchestrator

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed'
  }, 'the run to complete after the fallback wake review')
  await waitUntil(() => step === 5, 'the orchestrator to finish its report')

  assert.equal(legacyWakesSeen, 1, 'the post-turn review wake card was delivered exactly once')
  assert.equal(promptsSeen, 1, 'the same-turn prompt was delivered exactly once for the suspension')
  assert.equal(turnStartsAfterWake, 2, 'the legacy wake opened a second turn')
  assert.match(resumeResultText, /waiting-review/u)
})
