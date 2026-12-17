import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PORTFOLIO_CONTROLLER_ACTIONS,
  PORTFOLIO_CONTROLLER_PROMPT_MARKER,
  PORTFOLIO_CONTROLLER_SESSION_NAME,
  PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST,
  PORTFOLIO_CONTROLLER_TOOL_NAME,
  portfolioControllerPrompt,
  portfolioControllerScopes,
  portfolioControllerStatePath,
  portfolioControllerToolDenial,
} from '../src/portfolio-controller.js'

test('the Portfolio Controller has one deterministic Session name and marker', () => {
  assert.equal(PORTFOLIO_CONTROLLER_SESSION_NAME, 'portfolio-controller')
  assert.equal(PORTFOLIO_CONTROLLER_PROMPT_MARKER, 'Superagent Portfolio Controller')
  const prompt = portfolioControllerPrompt()
  assert.ok(prompt.includes(PORTFOLIO_CONTROLLER_PROMPT_MARKER))
  assert.match(prompt, /not bound to any Workspace/u)
  assert.match(prompt, /explicitly/u)
  assert.match(prompt, /cannot create or edit tickets/u)
  assert.match(prompt, /Context authority/u)
  assert.match(prompt, /permission/i)
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('need_you'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('status'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('delegate'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('batch_authorize'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('batch_status'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('batch_open'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('batch_revoke'))
  assert.ok(PORTFOLIO_CONTROLLER_ACTIONS.includes('batch_advance'))
  assert.match(prompt, /workspace-batch/)
  assert.match(prompt, /batch_authorize/)
  assert.match(prompt, /SUPERAGENT_REPORT <state>/u)
  assert.match(prompt, /- "completed":/u)
  assert.match(prompt, /- "need-human":/u)
  assert.match(prompt, /- "failed":/u)
  assert.match(prompt, /batch_advance/u)
})

test('the Portfolio Controller whitelist allows only its own tool and read-only tools', () => {
  assert.deepEqual(
    [...PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST],
    ['read', 'glob', 'grep', PORTFOLIO_CONTROLLER_TOOL_NAME],
  )
  assert.equal(PORTFOLIO_CONTROLLER_TOOL_NAME, 'superagent_portfolio')
})

test('only the exact controller Session is subject to the controller role guard', () => {
  portfolioControllerScopes.set('controller-session')
  try {
    // Outside the controller role nothing changes.
    assert.equal(portfolioControllerToolDenial('worker-session', 'read', {}), undefined)
    assert.equal(portfolioControllerToolDenial('worker-session', 'superagent_task', {}), undefined)

    // The controller may use read-only tools and its scheduling tool.
    assert.equal(portfolioControllerToolDenial('controller-session', 'read', {}), undefined)
    assert.equal(portfolioControllerToolDenial('controller-session', 'glob', {}), undefined)
    assert.equal(portfolioControllerToolDenial('controller-session', 'grep', {}), undefined)
    assert.equal(
      portfolioControllerToolDenial('controller-session', 'superagent_portfolio', { action: 'workspaces' }),
      undefined,
    )
    for (const action of [
      'need_you',
      'status',
      'delegate',
      'batch_authorize',
      'batch_status',
      'batch_open',
      'batch_revoke',
      'batch_advance',
    ]) {
      assert.equal(
        portfolioControllerToolDenial('controller-session', 'superagent_portfolio', { action }),
        undefined,
      )
    }

    // Definition, Context and Workspace tools are refused with a stable code.
    for (const name of [
      'superagent_task',
      'superagent_context',
      'superagent_context_brief',
      'superagent_task_packet',
      'superagent_worker',
      'superagent_run',
      'superagent_review',
      'superagent_recover',
      'superagent_init',
      'superagent_workspace',
      'skill',
      'bash',
    ]) {
      const denial = portfolioControllerToolDenial('controller-session', name, {})
      assert.ok(denial, `${name} is refused for the controller`)
      assert.equal(denial.info?.code, 'PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED')
      assert.match(denial.reason, /Portfolio Controller whitelist/u)
    }

    // Only the scheduling/read actions of the controller tool are allowed.
    const forbidden = portfolioControllerToolDenial('controller-session', 'superagent_portfolio', {
      action: 'create_ticket',
    })
    assert.ok(forbidden)
    assert.equal(forbidden.info?.code, 'PORTFOLIO_CONTROLLER_ACTION_FORBIDDEN')
    assert.match(forbidden.reason, /schedules only/u)
  } finally {
    portfolioControllerScopes.clear()
  }
})

test('the controller state path lives in the plugin data directory', () => {
  assert.match(portfolioControllerStatePath().replaceAll('\\', '/'), /data\/dsh-superagent-workbench\/portfolio-controller\.json$/u)
})
