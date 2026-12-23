import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  ORCHESTRATOR_MIN_SUBAGENT_DEPTH,
  ORCHESTRATOR_REPORT_STATES,
  ORCHESTRATOR_TOOL_ALLOWLIST,
  assistantOutputText,
  fixedOrchestratorKey,
  mutateFixedOrchestratorState,
  orchestratorPrompt,
  orchestratorScopeFromGrant,
  orchestratorScopes,
  orchestratorSessionName,
  orchestratorToolDenial,
  orchestratorWorkingDirectory,
  parseOrchestratorReport,
  readFixedOrchestrator,
  renderOrchestratorReport,
  sameTaskPlan,
  withOrchestratorWorkspaceBinding,
} from '../src/orchestrator.js'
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

    assert.equal(orchestratorToolDenial(sessionId, 'write', {} )?.info?.code, 'ORCHESTRATOR_TOOL_NOT_ALLOWED')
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
