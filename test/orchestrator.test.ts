import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  ORCHESTRATOR_INTEGRATION_WAKE_NOTIFICATION_KIND,
  ORCHESTRATOR_MIN_SUBAGENT_DEPTH,
  ORCHESTRATOR_REPORT_NOTIFICATION_KIND,
  ORCHESTRATOR_REPORT_SOURCE_KIND,
  ORCHESTRATOR_REPORT_STATES,
  ORCHESTRATOR_REVIEW_NOTIFICATION_KIND,
  ORCHESTRATOR_STANDBY_NOTIFICATION_KIND,
  ORCHESTRATOR_START_NOTIFICATION_KIND,
  ORCHESTRATOR_TOOL_ALLOWLIST,
  assistantOutputText,
  createOrchestratorReportMessage,
  fixedOrchestratorActivationPrompt,
  fixedOrchestratorKey,
  fixedOrchestratorStandbyPrompt,
  mutateFixedOrchestratorState,
  orchestratorPrompt,
  orchestratorRoleContract,
  orchestratorScopeFromGrant,
  orchestratorScopes,
  orchestratorSessionName,
  orchestratorToolDenial,
  orchestratorIntegrationWakeNotification,
  orchestratorNotificationLane,
  orchestratorReportNotification,
  orchestratorReviewNotification,
  orchestratorStartNotification,
  orchestratorStandbyNotification,
  orchestratorWorkingDirectory,
  parseOrchestratorReport,
  readFixedOrchestrator,
  renderOrchestratorReport,
  sameTaskPlan,
  withOrchestratorWorkspaceBinding,
} from '../src/orchestrator.js'
import {
  buildSessionNotificationCard,
  sessionNotificationKey,
  sessionNotificationText,
} from '../src/session-notifications.js'
import { orchestratorFailureNeedYouRow } from '../src/task-stage.js'
import { portfolioControllerPrompt } from '../src/portfolio-controller.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { RunGrantRecord } from '../src/run-grant.js'
import type { WorkspaceOperations, WorkspaceResult } from '../src/workspace-operations.js'
import type { WorkspaceRunRecord } from '../src/workspace-run.js'
import type { WorkspaceRunTaskPlan } from '../src/workspace-run-operations.js'

const plan = [{
  task: 'demo/01',
  goal: 'Build the header widget.',
  acceptance: ['The header renders the blue widget.', 'The test command passes.'],
  nonGoals: ['Do not change unrelated components.'],
  readOnly: false,
  repos: [{
    repo: 'repo-a',
    writablePaths: ['src/task-01.ts'],
    writableModules: ['widget'],
    testEnvironment: 'pnpm test',
    testEvidence: 'pnpm test passes',
  }],
  facts: [],
  permissions: {
    tools: ['read', 'write', 'bash'],
    skills: [],
    readBoundary: ['Read the assigned task worktree and Workspace docs.'],
    writeBoundary: ['Write only the listed paths in the assigned task worktree.'],
    whenToReportOrAsk: ['Ask the Domain Lead before widening the scope.'],
  },
}] as unknown as WorkspaceRunTaskPlan[]

function registerScope(sessionId: string): void {
  orchestratorScopes.register({
    sessionId,
    workspace: '/workspace',
    feature: 'demo',
    grantId: 'grant-1',
    authorizedBy: 'main-1',
    name: 'orchestrator-demo-grant-1',
    plan,
    startedAt: new Date().toISOString(),
    started: false,
  })
}

test('orchestrator Session names follow the subagent name contract and bind one grant', () => {
  const name = orchestratorSessionName('Demo Feature', 'a1b2c3d4-e5f6')
  assert.match(name, /^[a-z][a-z0-9-]{0,31}$/u)
  assert.ok(name.length <= 32)
  assert.equal(name, 'orchestrator-demo-featu-a1b2c3d4')
  assert.notEqual(name, 'lead')
  assert.notEqual(
    orchestratorSessionName('demo', '11111111-aaaa'),
    orchestratorSessionName('demo', '22222222-bbbb'),
    'different grants get different orchestrator names',
  )
  // A non-latin feature still has a valid, deterministic name.
  assert.match(orchestratorSessionName('中文 feature', 'ffffffff-0000'), /^orchestrator-feature-ffffffff$/u)
})

test('the orchestrator Session cwd is the feature directory under the Workspace', () => {
  assert.equal(
    orchestratorWorkingDirectory('/workspaces/demo', 'feature-a'),
    '/workspaces/demo/.scratch/feature-a',
    'the orchestrator starts in .scratch/<feature>/, not at the grant root',
  )
  assert.equal(
    orchestratorWorkingDirectory('/workspaces/demo/', 'feature-a'),
    '/workspaces/demo/.scratch/feature-a',
    'a trailing separator on the Workspace root does not double the separator',
  )
  assert.equal(
    orchestratorWorkingDirectory('/workspaces/demo', '中文 feature'),
    '/workspaces/demo/.scratch/中文 feature',
    'the feature name is used verbatim, like the Workspace feature paths',
  )
})

test('the orchestrator prompt names the grant, the loop action, and the boundary', () => {
  const prompt = orchestratorPrompt({
    feature: 'demo',
    grantId: 'grant-1',
    workspace: '/workspace',
    taskCount: 2,
  })
  assert.match(prompt, /Superagent Run Orchestrator/u)
  // The fallback materialisation path delivers the SAME role contract as the
  // first-finalisation path, exactly once, ahead of this run's grant facts.
  const contract = orchestratorRoleContract({ feature: 'demo', workspace: '/workspace' })
  assert.equal(prompt.split(contract).length - 1, 1, 'the contract is delivered exactly once')
  assert.equal(prompt.startsWith(contract), true, 'the activation opens with the contract')
  assert.match(prompt.slice(contract.length), /authorized one run under run grant grant-1/u,
    'the grant facts follow the contract')
  assert.match(prompt, /grant-1/u)
  assert.match(prompt, /"action": "start"/u)
  assert.match(prompt, /Do not call action "issue"/u)
  assert.match(prompt, /dispatch Workers, integrate their results and own this feature's overall review/u)
  assert.match(prompt, /Scheduling belongs to the Portfolio Controller/u)
  assert.match(prompt, /Session working directory is the feature directory/u)
  assert.match(prompt, /\/workspace\/\.scratch\/demo/u)
  assert.match(prompt, /cannot create tickets, change acceptance criteria/u)
  assert.match(prompt, /superagent_review/u)
  assert.match(prompt, /findingTasks/u)
  assert.match(prompt, /close_issues/u)
  assert.equal(prompt.includes('send_message'), false, 'the prompt never names a messaging tool')
  assert.deepEqual([...ORCHESTRATOR_REPORT_STATES], ['completed', 'need-human', 'waiting', 'failed'])
  for (const state of ORCHESTRATOR_REPORT_STATES) {
    assert.ok(prompt.includes(`SUPERAGENT_REPORT ${state}`), `the prompt offers the ${state} report state`)
  }
  assert.match(prompt, /self-healing wait/u)
  assert.match(prompt, /no-progressable-work/u)
  assert.match(prompt, /no human action is required/u)
  assert.match(prompt, /never failed/u)
  assert.match(prompt, /real failure/u)
  assert.match(prompt, /final answer/u)
  assert.match(prompt, /Host parses this line/u)
  assert.equal(prompt.includes('"lead"'), false, 'the prompt never hard-codes a recipient')
})

test('the Portfolio Controller prompt records a waiting report without notifying or reading need_you', () => {
  const prompt = portfolioControllerPrompt()
  assert.match(prompt, /- "waiting":/u)
  assert.match(prompt, /self-healing wait/u)
  assert.match(prompt, /no-progressable-work/u)
  assert.match(prompt, /Record the report only/u)
  assert.match(prompt, /do not notify the human/u)
  assert.match(prompt, /do not read need_you/u)
  assert.match(prompt, /do not call batch_advance/u)
  assert.match(prompt, /do not urge anyone/u)
})

test('the orchestrator report parser reads the four states and keeps the free-form detail', () => {
  const completed = parseOrchestratorReport(
    'SUPERAGENT_REPORT completed\nworkspace: /ws\nfeature: demo\ngrant: grant-1\nThe review passed.',
  )
  assert.equal(completed?.state, 'completed')
  assert.match(completed?.detail ?? '', /workspace: \/ws/u)
  assert.match(completed?.detail ?? '', /The review passed\./u)
  assert.equal(completed?.text, 'SUPERAGENT_REPORT completed\nworkspace: /ws\nfeature: demo\ngrant: grant-1\nThe review passed.')

  assert.equal(parseOrchestratorReport('SUPERAGENT_REPORT need-human')?.state, 'need-human')
  const waiting = parseOrchestratorReport('SUPERAGENT_REPORT waiting\nwaiting for another feature to finish')
  assert.equal(waiting?.state, 'waiting')
  assert.match(waiting?.detail ?? '', /waiting for another feature to finish/u)
  assert.equal(parseOrchestratorReport('SUPERAGENT_REPORT waiting')?.state, 'waiting')
  assert.equal(parseOrchestratorReport('SUPERAGENT_REPORT failed')?.state, 'failed')
  // A marker line after a short preamble is still a valid report.
  const late = parseOrchestratorReport('Finished the loop.\r\n**SUPERAGENT_REPORT completed**\r\nreview.md')
  assert.equal(late?.state, 'completed')
  assert.match(late?.detail ?? '', /review\.md/u)

  assert.equal(parseOrchestratorReport('all done, I think'), undefined)
  assert.equal(parseOrchestratorReport('SUPERAGENT_REPORT maybe later'), undefined)
  assert.equal(parseOrchestratorReport('SUPERAGENT_REPORTcompleted'), undefined)
  assert.equal(parseOrchestratorReport(''), undefined)
})

test('the Host renders the parsed report with authoritative facts and reads terminal output text', () => {
  const parsed = parseOrchestratorReport('SUPERAGENT_REPORT need-human — waiting for the header colour')
  assert.ok(parsed)
  const text = renderOrchestratorReport(parsed, {
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-1',
  })
  assert.match(text, /^SUPERAGENT_REPORT need-human\nworkspace: \/ws\nfeature: demo\ngrant: grant-1\n/u)
  assert.match(text, /waiting for the header colour/u)

  const waitingParsed = parseOrchestratorReport('SUPERAGENT_REPORT waiting\nwaiting on feature verify-config')
  assert.ok(waitingParsed)
  const waitingText = renderOrchestratorReport(waitingParsed, {
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-1',
  })
  assert.match(waitingText, /^SUPERAGENT_REPORT waiting\nworkspace: \/ws\nfeature: demo\ngrant: grant-1\n/u)
  assert.match(waitingText, /waiting on feature verify-config/u)

  assert.equal(
    assistantOutputText([
      { type: 'text', text: 'SUPERAGENT_REPORT ' },
      { type: 'tool-call', id: 'x', name: 'y', arguments: '{}' } as never,
      { type: 'text', text: 'completed' },
    ]),
    'SUPERAGENT_REPORT completed',
  )
  assert.equal(assistantOutputText(undefined), '')
})

test('the orchestrator chain turns each message into one compact Host notification card', () => {
  const at = new Date('2026-12-29T12:00:00.000Z')
  const standby = orchestratorStandbyNotification({ workspace: '/ws', feature: 'demo' })
  const standbyCard = buildSessionNotificationCard(standby, at)
  // The card is the whole model-facing text: one JSON object, no prose block.
  const standbyText = sessionNotificationText(standbyCard)
  assert.equal(standbyText.startsWith('{'), true)
  assert.equal(standbyText.includes('\n'), false)
  assert.deepEqual(JSON.parse(standbyText), standbyCard)
  assert.equal(standbyCard.v, 1)
  assert.equal(standbyCard.k, ORCHESTRATOR_STANDBY_NOTIFICATION_KIND)
  assert.equal(standbyCard.l, orchestratorNotificationLane('/ws', 'demo'))
  assert.equal(standbyCard.f, 'demo')
  assert.deepEqual(standbyCard.a, { ws: '/ws', f: 'demo' })
  assert.deepEqual(standbyCard.r, { t: 'superagent_run', a: 'status', w: '/ws', f: 'demo' })
  assert.match(standbyCard.p, /Superagent Run Orchestrator/u)
  assert.match(standbyCard.n, /Do not call any tool/u)
  assert.ok(standbyCard.p.length <= 160)
  assert.ok(standbyCard.c >= standbyCard.p.length)
  assert.match(standbyCard.ver, /^[0-9a-f]{64}$/u)
  assert.equal(standbyCard.at, at.toISOString())
  // The standby card itself stays one compact JSON object: the role contract
  // never moves into it.
  const standbyPrompt = fixedOrchestratorStandbyPrompt({ workspace: '/ws', feature: 'demo' })
  assert.equal(standbyPrompt.startsWith('{'), true, 'the standby prompt starts with the card')
  assert.equal(standbyPrompt.includes('\n'), false, 'the standby prompt is one compact JSON line')
  assert.equal(JSON.parse(standbyPrompt).k, ORCHESTRATOR_STANDBY_NOTIFICATION_KIND)
  assert.equal(JSON.parse(standbyPrompt).p, standbyCard.p)
  assert.equal(JSON.parse(standbyPrompt).n, standbyCard.n)
  assert.equal(standbyPrompt.includes('SUPERAGENT_REPORT'), false, 'the card carries no report contract')
  assert.equal(standbyPrompt.includes('You are the run orchestrator'), false, 'the card carries no role contract')
  assert.equal(standby.disposition, 'actionable')
})

test('the first-finalisation activation delivers the role and report contract once, then the compact standby card', () => {
  const contract = orchestratorRoleContract({ workspace: '/ws', feature: 'demo' })
  // The contract is grant-independent: the Session has no grant at first
  // finalisation, yet it must already know its tools, review entry and report.
  assert.equal(contract.includes('grant-1'), false)
  assert.match(contract, /Superagent Run Orchestrator/u)
  assert.match(contract, /You are the run orchestrator for Superagent feature "demo" in the Workspace at \/ws\./u)
  assert.match(contract, /Session working directory is the feature directory "\/ws\/\.scratch\/demo"/u)
  assert.match(contract, /You may call superagent_run, superagent_task,/u)
  assert.match(contract, /superagent_task_packet, superagent_worker, superagent_review and read-only tools/u)
  assert.match(contract, /You cannot create tickets, change acceptance criteria/u)
  assert.match(contract, /own this feature's overall review/u)
  assert.match(contract, /Scheduling belongs to the Portfolio Controller/u)
  assert.match(contract, /call superagent_review action "status"/u)
  assert.match(contract, /findingTasks/u)
  assert.match(contract, /close_issues/u)
  assert.equal(contract.includes('send_message'), false)
  for (const state of ORCHESTRATOR_REPORT_STATES) {
    assert.ok(contract.includes(`SUPERAGENT_REPORT ${state}`), `the contract offers the ${state} report state`)
  }
  assert.match(contract, /recorded as a missing/u)
  assert.match(contract, /surfaced to a person as need-you/u)
  assert.match(contract, /After the report, stop and wait/u)

  const card = fixedOrchestratorStandbyPrompt({ workspace: '/ws', feature: 'demo' })
  const activation = fixedOrchestratorActivationPrompt({ workspace: '/ws', feature: 'demo' })
  // Each builder stamps the card with the current time, so compare the JSON
  // without `at`; the two calls may land in different milliseconds under the
  // full test suite.
  assert.equal(activation.startsWith(`${contract}\n\n`), true, 'the contract opens the activation')
  assert.equal(activation.split(contract).length - 1, 1, 'the contract is delivered exactly once')
  const activationCard = JSON.parse(activation.slice(activation.indexOf('{"v":1')))
  const standaloneCard = JSON.parse(card)
  const { at: activationAt, ...activationCardRest } = activationCard
  const { at: standaloneAt, ...standaloneCardRest } = standaloneCard
  assert.ok(activationAt.length > 0)
  assert.ok(standaloneAt.length > 0)
  assert.deepEqual(activationCardRest, standaloneCardRest,
    'the compact standby card closes the activation with the same fields')
  assert.equal(activationCard.k, ORCHESTRATOR_STANDBY_NOTIFICATION_KIND)
})

test('no later orchestrator wake card repeats the role and report contract', () => {
  const contract = orchestratorRoleContract({ workspace: '/ws', feature: 'demo' })
  const cards = [
    orchestratorStandbyNotification({ workspace: '/ws', feature: 'demo' }),
    orchestratorStartNotification({ workspace: '/ws', feature: 'demo', grantId: 'grant-1', taskCount: 2 }),
    orchestratorIntegrationWakeNotification({
      workspace: '/ws',
      feature: 'demo',
      grantId: 'grant-1',
      reason: 'terminal',
      request: { id: 'req-1', task: 'demo/01', kind: 'task', status: 'done', outcome: 'integrated' },
      version: 'v1',
    }),
    orchestratorReviewNotification({ workspace: '/ws', feature: 'demo', grantId: 'grant-1', taskIds: ['demo/01'] }),
  ].map(facts => sessionNotificationText(buildSessionNotificationCard(facts, new Date('2026-12-29T12:00:00.000Z'))))
  for (const cardText of cards) {
    assert.equal(cardText.includes('\n'), false, 'a wake card stays one compact JSON line')
    assert.equal(cardText.includes(contract), false, 'a wake card never carries the role contract')
    assert.equal(cardText.includes('You are the run orchestrator'), false)
    assert.equal(cardText.includes('You may call superagent_run'), false)
    assert.ok(cardText.length <= 900, `a wake card stays compact (${cardText.length} chars)`)
  }
})

test('the delegate start card carries only the grant facts and names the one loop action', () => {
  const start = orchestratorStartNotification({
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-1',
    taskCount: 3,
  })
  const card = buildSessionNotificationCard(start, new Date('2026-12-29T12:00:00.000Z'))
  assert.equal(card.k, ORCHESTRATOR_START_NOTIFICATION_KIND)
  assert.equal(card.a.g, 'grant-1')
  assert.equal(card.a.tc, 3)
  assert.match(card.n, /superagent_run/u)
  assert.match(card.n, /"grantId":"grant-1"/u)
  assert.match(card.p, /Run grant grant-1/u)
  // The role contract stays in the first activation; the wake does not repeat it.
  assert.equal(JSON.stringify(card).includes('SUPERAGENT_REPORT completed'), false)
  assert.equal(start.decision, 'grant-1')
  // A different grant is a different decision: the two never coalesce.
  const other = orchestratorStartNotification({
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-2',
    taskCount: 3,
  })
  assert.notEqual(sessionNotificationKey(start), sessionNotificationKey(other))
  // A newer version of the SAME grant replaces the queued older one.
  const newer = orchestratorStartNotification({
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-1',
    taskCount: 4,
  })
  assert.equal(sessionNotificationKey(start), sessionNotificationKey(newer))
  assert.notEqual(
    buildSessionNotificationCard(newer).ver,
    buildSessionNotificationCard(start).ver,
  )
})

test('the waiting-integration wake names the finished request or the restart scan under the same grant', () => {
  const terminal = orchestratorIntegrationWakeNotification({
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-1',
    reason: 'terminal',
    request: { id: 'req-1', task: 'demo/01', kind: 'task', status: 'done', outcome: 'integrated' },
    version: 'v1',
  })
  const card = buildSessionNotificationCard(terminal)
  assert.equal(card.k, ORCHESTRATOR_INTEGRATION_WAKE_NOTIFICATION_KIND)
  assert.equal(card.a.g, 'grant-1')
  assert.equal(card.a.rq, 'req-1')
  assert.equal(card.a.st, 'done')
  assert.match(card.p, /The integration queue request req-1/u)
  assert.match(card.p, /is still suspended in waiting-integration/u)
  assert.equal(card.a.o, 'integrated')
  assert.match(card.n, /same grant/u)
  assert.match(card.n, /Do not issue a new grant/u)

  const restart = orchestratorIntegrationWakeNotification({
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-1',
    reason: 'restart',
    requestIds: ['req-1', 'req-2'],
    version: 'v2',
  })
  const restartCard = buildSessionNotificationCard(restart)
  assert.deepEqual(restartCard.a.rq, ['req-1', 'req-2'])
  assert.match(restartCard.p, /The Host restarted/u)
  assert.match(restartCard.p, /no longer pending/u)
  assert.match(restartCard.p, /waiting-integration/u)
  // Both wakes are one decision (continue under the same grant): they share a
  // queue key, so only the newest version is delivered.
  assert.equal(sessionNotificationKey(terminal), sessionNotificationKey(restart))
  assert.notEqual(terminal.version, restart.version)
})

test('the waiting-review card carries the finalised Task set and the review read pointer', () => {
  const review = orchestratorReviewNotification({
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-1',
    taskIds: ['demo/02', 'demo/01'],
  })
  const card = buildSessionNotificationCard(review)
  assert.equal(card.k, ORCHESTRATOR_REVIEW_NOTIFICATION_KIND)
  assert.equal(card.a.g, 'grant-1')
  assert.deepEqual(card.a.tx, ['demo/02', 'demo/01'])
  assert.deepEqual(card.r, { t: 'superagent_review', a: 'status', w: '/ws', f: 'demo' })
  assert.match(card.n, /in this same turn/u)
  assert.match(card.p, /no current pass overall review/u)
  // The post-turn fallback asks for the same review: same decision, same key,
  // and its version ignores the task-id order.
  const afterTurn = orchestratorReviewNotification({
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-1',
    taskIds: ['demo/01', 'demo/02'],
    afterTurn: true,
  })
  assert.equal(sessionNotificationKey(review), sessionNotificationKey(afterTurn))
  assert.equal(buildSessionNotificationCard(afterTurn).ver, card.ver)
  assert.match(buildSessionNotificationCard(afterTurn).n, /before anything else/u)
  assert.equal(buildSessionNotificationCard(afterTurn).n.includes('in this same turn'), false)
  // A different grant is a different decision and is never merged.
  const otherGrant = orchestratorReviewNotification({
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-2',
    taskIds: ['demo/01', 'demo/02'],
  })
  assert.notEqual(sessionNotificationKey(review), sessionNotificationKey(otherGrant))
})

test('the orchestrator report card keeps the state, the grant and a bounded preview behind the run read pointer', () => {
  const report = parseOrchestratorReport(
    'SUPERAGENT_REPORT waiting\nwaiting on no-progressable-work for feature verify-config',
  )
  assert.ok(report)
  const notification = orchestratorReportNotification({
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-1',
    report,
  })
  const card = buildSessionNotificationCard(notification)
  assert.equal(card.k, ORCHESTRATOR_REPORT_NOTIFICATION_KIND)
  assert.equal(card.a.st, 'waiting')
  assert.equal(card.a.g, 'grant-1')
  assert.match(card.p, /^SUPERAGENT_REPORT waiting/u)
  assert.match(card.p, /no-progressable-work/u)
  assert.deepEqual(card.r, { t: 'superagent_run', a: 'status', w: '/ws', f: 'demo' })
  assert.match(card.n, /self-healing wait/u)

  // The Host report message keeps its plugin source, now declared as a notice
  // card, and its content is that compact card.
  const message = createOrchestratorReportMessage(sessionNotificationText(card), {
    state: report.state,
    grantId: 'grant-1',
  })
  assert.equal(message.source.kind, ORCHESTRATOR_REPORT_SOURCE_KIND)
  assert.notEqual(String(message.source.kind), 'user')
  assert.equal(message.source.form, 'notice')
  assert.equal(message.source.state, 'waiting')
  assert.equal(message.source.grantId, 'grant-1')
  assert.equal(typeof message.source.summary, 'string')
  assert.equal(message.source.summary.length > 0, true)
  const block = message.content[0]
  assert.equal(block?.type, 'text')
  assert.deepEqual(JSON.parse(block.text), card)

  // Every state is actionable; the state and the detail both version the card.
  assert.equal(notification.disposition, 'actionable')
  const failed = parseOrchestratorReport('SUPERAGENT_REPORT failed\nverification failed')
  assert.ok(failed)
  const failedCard = buildSessionNotificationCard(orchestratorReportNotification({
    workspace: '/ws',
    feature: 'demo',
    grantId: 'grant-1',
    report: failed,
  }))
  assert.equal(failedCard.a.st, 'failed')
  assert.notEqual(failedCard.ver, card.ver)
  assert.match(failedCard.n, /re-authorize or retry/u)
})

test('the orchestrator tool whitelist is read-only tools plus the scheduling and review families', () => {
  assert.deepEqual(
    [...ORCHESTRATOR_TOOL_ALLOWLIST].sort(),
    ['glob', 'grep', 'read', 'superagent_review', 'superagent_run', 'superagent_task', 'superagent_task_packet', 'superagent_worker'].sort(),
  )
  assert.equal(ORCHESTRATOR_MIN_SUBAGENT_DEPTH, 2)
})

test('a registered orchestrator may dispatch, integrate and review but has no definition authority', () => {
  const sessionId = 'orchestrator-unit'
  registerScope(sessionId)
  try {
    assert.equal(orchestratorToolDenial(sessionId, 'read', { path: 'x' }), undefined)
    assert.equal(orchestratorToolDenial(sessionId, 'superagent_run', { action: 'start', grantId: 'grant-1' }), undefined)
    assert.equal(orchestratorToolDenial(sessionId, 'superagent_run', { action: 'status' }), undefined)
    assert.equal(orchestratorToolDenial(sessionId, 'superagent_task', { action: 'list', feature: 'demo' }), undefined)
    assert.equal(orchestratorToolDenial(sessionId, 'superagent_task_packet', { ...plan[0], feature: 'demo' }), undefined)
    assert.equal(orchestratorToolDenial(sessionId, 'superagent_worker', { ...plan[0], feature: 'demo' }), undefined)
    assert.equal(orchestratorToolDenial(sessionId, 'superagent_review', { action: 'status', feature: 'demo' }), undefined)
    assert.equal(
      orchestratorToolDenial(sessionId, 'superagent_review', {
        action: 'record',
        feature: 'demo',
        verdict: 'findings',
        summary: 'The header is missing its acceptance-criteria test.',
        findings: ['No test for the header widget.'],
      }),
      undefined,
    )
    assert.equal(orchestratorToolDenial(sessionId, 'superagent_review', { action: 'auxiliary', feature: 'demo' }), undefined)
    assert.equal(
      orchestratorToolDenial(sessionId, 'send_message', { agent: 'lead', message: 'SUPERAGENT_REPORT completed' })?.info?.code,
      'ORCHESTRATOR_TOOL_NOT_ALLOWED',
      'the report path never depends on a messaging tool being granted',
    )

    const writeDenial = orchestratorToolDenial(sessionId, 'write', {})
    assert.equal(writeDenial?.info?.code, 'ORCHESTRATOR_TOOL_NOT_ALLOWED')
    assert.match(writeDenial?.reason ?? '', /read, glob and grep/u,
      'the refusal points at the allowed read-only tools')
    assert.match(writeDenial?.reason ?? '', /need-human/u,
      'the refusal also points at reporting need-human instead of escalating')
    assert.equal(orchestratorToolDenial(sessionId, 'run_code', {})?.info?.code, 'ORCHESTRATOR_TOOL_NOT_ALLOWED')
    assert.equal(orchestratorToolDenial(sessionId, 'superagent_context', {})?.info?.code, 'ORCHESTRATOR_TOOL_NOT_ALLOWED')
    assert.equal(orchestratorToolDenial(sessionId, 'superagent_workspace', {})?.info?.code, 'ORCHESTRATOR_TOOL_NOT_ALLOWED')

    assert.equal(
      orchestratorToolDenial(sessionId, 'superagent_review', { action: 'close_issues', feature: 'demo' })?.info?.code,
      'ORCHESTRATOR_REVIEW_ACTION_FORBIDDEN',
    )
    assert.match(
      orchestratorToolDenial(sessionId, 'superagent_review', { action: 'close_issues', feature: 'demo' })?.reason ?? '',
      /close_issues|external issue/u,
    )
    assert.equal(
      orchestratorToolDenial(sessionId, 'superagent_review', {
        action: 'record',
        feature: 'demo',
        verdict: 'findings',
        summary: 's',
        findings: ['f'],
        findingTasks: [{ title: 'A follow-up Task' }],
      })?.info?.code,
      'ORCHESTRATOR_DEFINITION_FORBIDDEN',
    )
    assert.match(
      orchestratorToolDenial(sessionId, 'superagent_review', {
        action: 'record',
        feature: 'demo',
        verdict: 'findings',
        summary: 's',
        findings: ['f'],
        findingTasks: [],
      })?.reason ?? '',
      /findingTasks|definition authority/u,
    )

    assert.equal(
      orchestratorToolDenial(sessionId, 'superagent_run', { action: 'issue' })?.info?.code,
      'ORCHESTRATOR_RUN_ACTION_FORBIDDEN',
    )
    assert.equal(
      orchestratorToolDenial(sessionId, 'superagent_task', { action: 'report_bug' })?.info?.code,
      'ORCHESTRATOR_DEFINITION_FORBIDDEN',
    )
    assert.equal(
      orchestratorToolDenial(sessionId, 'superagent_task', { action: 'import_issue_apply' })?.info?.code,
      'ORCHESTRATOR_DEFINITION_FORBIDDEN',
    )
    assert.match(
      orchestratorToolDenial(sessionId, 'superagent_task', { action: 'report_bug' })?.reason ?? '',
      /definition authority/u,
    )
  } finally {
    orchestratorScopes.release(sessionId)
  }
})

test('the orchestrator cannot change acceptance, permissions or scope of the delegated plan', () => {
  const sessionId = 'orchestrator-plan-unit'
  registerScope(sessionId)
  try {
    const changedAcceptance = {
      ...plan[0],
      feature: 'demo',
      acceptance: ['A changed acceptance'],
    }
    const denied = orchestratorToolDenial(sessionId, 'superagent_worker', changedAcceptance)
    assert.equal(denied?.info?.code, 'ORCHESTRATOR_DEFINITION_FORBIDDEN')
    assert.match(denied?.reason ?? '', /acceptance criteria/u)

    const widenedPermissions = {
      ...plan[0],
      feature: 'demo',
      permissions: { ...plan[0].permissions, tools: ['read', 'write', 'bash', 'subagent'] },
    }
    assert.equal(
      orchestratorToolDenial(sessionId, 'superagent_worker', widenedPermissions)?.info?.code,
      'ORCHESTRATOR_DEFINITION_FORBIDDEN',
    )
    assert.equal(
      orchestratorToolDenial(sessionId, 'superagent_task_packet', { ...plan[0], task: 'demo/99', feature: 'demo' })?.info?.code,
      'ORCHESTRATOR_DEFINITION_FORBIDDEN',
    )

    assert.equal(sameTaskPlan(plan, JSON.parse(JSON.stringify(plan)) as WorkspaceRunTaskPlan[]), true)
    assert.equal(
      sameTaskPlan(plan, [{ ...plan[0], acceptance: ['changed'] }] as WorkspaceRunTaskPlan[]),
      false,
    )
  } finally {
    orchestratorScopes.release(sessionId)
  }
})

test('an unregistered Session never gets the orchestrator whitelist', () => {
  assert.equal(orchestratorToolDenial('not-an-orchestrator', 'superagent_run', { action: 'start' }), undefined)
  assert.equal(orchestratorScopes.has('not-an-orchestrator'), false)
})

test('a durable orchestrator grant rebuilds the role scope without any in-memory registration', () => {
  const grant: RunGrantRecord = {
    id: 'grant-1',
    workspace: '/workspace',
    feature: 'demo',
    authorizedBy: 'main-1',
    orchestrator: 'orchestrator-1',
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-02T00:00:00.000Z',
    status: 'revoked',
  }
  const record = {
    workspace: '/workspace',
    feature: 'demo',
    planningSessionId: 'main-1',
    owner: 'orchestrator-1',
    grantId: 'grant-1',
    status: 'stopped',
    startedAt: '2026-01-01T00:01:00.000Z',
    updatedAt: '2026-01-01T00:02:00.000Z',
    maxConcurrent: 1,
    tasks: {},
    plan,
  } as unknown as WorkspaceRunRecord

  const rebuilt = orchestratorScopeFromGrant(grant, record)
  assert.ok(rebuilt)
  assert.equal(rebuilt.sessionId, 'orchestrator-1')
  assert.equal(rebuilt.workspace, '/workspace')
  assert.equal(rebuilt.feature, 'demo')
  assert.equal(rebuilt.grantId, 'grant-1')
  assert.equal(rebuilt.authorizedBy, 'main-1')
  assert.equal(rebuilt.name, orchestratorSessionName('demo', 'grant-1'))
  assert.deepEqual(rebuilt.plan, plan)
  assert.equal(rebuilt.started, true)
  assert.equal(rebuilt.startedAt, '2026-01-01T00:01:00.000Z')
  assert.equal(orchestratorScopes.has('orchestrator-1'), false, 'the mapping itself registers nothing')

  // A grant that names no orchestrator never identifies a role.
  assert.equal(orchestratorScopeFromGrant({ ...grant, orchestrator: undefined }), undefined)

  // A foreign run record never supplies the delegated plan.
  const foreign = orchestratorScopeFromGrant(grant, { ...record, owner: 'someone-else' } as unknown as WorkspaceRunRecord)
  assert.equal(foreign?.sessionId, 'orchestrator-1')
  assert.deepEqual(foreign?.plan, [])

  // A revoked grant still names the Session: revocation stops a run, it does
  // not turn the orchestrator Session into an ordinary subagent.
  assert.equal(orchestratorScopeFromGrant({ ...grant, status: 'revoked' })?.sessionId, 'orchestrator-1')
  assert.equal(orchestratorScopeFromGrant({ ...grant, status: 'revoked' }, record)?.started, true)
})

test('the derived orchestrator-failure need-you row asks a person to re-authorize or retry', () => {
  const row = orchestratorFailureNeedYouRow({
    feature: 'demo',
    kind: 'model-error',
    message: 'the model stopped with reason error.',
  })
  assert.equal(row.id, 'orchestrator-failure:demo')
  assert.equal(row.feature, 'demo')
  assert.equal(row.waitsFor, 'blocked')
  assert.match(row.title, /Orchestrator failed for feature demo/u)
  assert.match(row.title, /Re-authorize or retry/u)
  assert.match(row.title, /model-error/u)
  assert.match(row.message, /the model stopped with reason error/u)
})

test('a missing orchestrator report gets its own derived need-you row with the closing text', () => {
  const row = orchestratorFailureNeedYouRow({
    feature: 'demo',
    kind: 'report-missing',
    message: 'orchestrator-report-missing: the orchestrator said it was done.',
  })
  assert.equal(row.id, 'orchestrator-report-missing:demo')
  assert.equal(row.feature, 'demo')
  assert.equal(row.waitsFor, 'blocked')
  assert.match(row.title, /Orchestrator report missing for feature demo/u)
  assert.match(row.title, /orchestrator-report-missing/u)
  assert.match(row.title, /the orchestrator said it was done/u)
  assert.match(row.title, /Re-authorize or retry/u)
})

test('the orchestrator scope layer delegates Host-internal minimal principals to the base binding', async () => {
  const delegated: string[] = []
  const base = {
    async requireBoundMain(input: { agent: Agent }): Promise<WorkspaceResult> {
      delegated.push(String(input.agent.id))
      return {
        workspace: {
          root: '/workspace',
          title: 'demo',
          initEligible: false,
          origin: 'created',
          planningSessionId: 'main-1',
          registered: true,
        },
      }
    },
  } as unknown as WorkspaceOperations
  const wrapped = withOrchestratorWorkspaceBinding(base)

  // The planning wake-up scan Agent and the cold auto-scheduler controller are
  // Agent-shaped values that carry only `id`. They are Host scanners, never
  // subagents, so the orchestrator layer must delegate them to the base
  // binding instead of dereferencing their missing `session`.
  await wrapped.requireBoundMain({ agent: { id: 'planning-wakeup-scan' } as unknown as Agent })
  await wrapped.requireBoundMain({ agent: { id: 'cold-auto-scheduler' } as unknown as Agent })

  assert.deepEqual(delegated, ['planning-wakeup-scan', 'cold-auto-scheduler'])
})

test('fixed-orchestrator mutations on the shared store serialize so concurrent writers never lose a record', async () => {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'fixed-orchestrator-mutate-'))
  process.env.DSH_HOME = home
  try {
    let enteredFirst!: () => void
    const firstEntered = new Promise<void>((resolve) => { enteredFirst = resolve })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    let secondRan = false

    const first = mutateFixedOrchestratorState(async (state) => {
      state.orchestrators[fixedOrchestratorKey('/workspace-a', 'feature-a')] = {
        workspace: '/workspace-a',
        feature: 'feature-a',
        sessionId: 'session-a',
        createdAt: '2026-12-01T00:00:00.000Z',
      }
      enteredFirst()
      await firstGate
      state.orchestrators[fixedOrchestratorKey('/workspace-a', 'feature-a')].name = 'set-after-wait'
    })
    await firstEntered
    const second = mutateFixedOrchestratorState(async (state) => {
      secondRan = true
      state.orchestrators[fixedOrchestratorKey('/workspace-b', 'feature-b')] = {
        workspace: '/workspace-b',
        feature: 'feature-b',
        sessionId: 'session-b',
        createdAt: '2026-12-02T00:00:00.000Z',
      }
    })
    // Let the second mutation reach the shared queue while the first holds it.
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(secondRan, false, 'the second mutation waits behind the first in the singleton queue')
    assert.equal(await readFixedOrchestrator('/workspace-b', 'feature-b'), undefined,
      'nothing is written before the queue reaches the second mutation')
    releaseFirst()
    await Promise.all([first, second])
    assert.equal(secondRan, true)

    const a = await readFixedOrchestrator('/workspace-a', 'feature-a')
    const b = await readFixedOrchestrator('/workspace-b', 'feature-b')
    assert.equal(a?.name, 'set-after-wait')
    assert.equal(b?.sessionId, 'session-b', 'the second write survives the first write')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})
