import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { TASK_TOOL_NAME, registerTaskTools } from '../src/task-tools.js'
import { EXECUTION_STATES } from '../src/task-tickets.js'
import type { TaskMutationResult, TaskOperations, TaskView } from '../src/task-operations.js'
import type { TaskWorktreeOperations, TaskWorktreeResult } from '../src/task-worktree-operations.js'
import type { TaskIntegrationOperations } from '../src/task-integration-operations.js'
import type { ExternalIssueOperations } from '../src/external-issue-operations.js'
import type { ExternalIssueImportOperations } from '../src/external-issue-import-operations.js'

interface StateSchema {
  type?: string
  enum?: string[]
  description?: string
}

interface TaskParameters {
  properties?: Record<string, StateSchema>
}

/**
 * Register the real task tool against a definition-capturing Host seam. The
 * operations are never called: only the public parameter schema is asserted.
 */
function registeredTaskDefinition(
  operations: TaskOperations,
  worktrees: TaskWorktreeOperations,
  preference: 'en' | 'zh' = 'en',
): ToolDefinition {
  const definitions = new Map<string, ToolDefinition>()
  const ctx = {
    reflect: {
      get: (name: string) => name === 'settings'
        ? { describe: () => [{ ns: 'locale', value: { preference } }] }
        : undefined,
    },
    agents: { list: () => [] },
    on: () => () => {},
    effect: () => () => {},
    tools: {
      register(definition: ToolDefinition) {
        definitions.set(definition.name, definition)
        return () => {}
      },
      guard: () => () => {},
    },
    logger: { warn() {} },
  } as unknown as Context
  registerTaskTools(
    ctx,
    operations,
    worktrees,
    {} as TaskIntegrationOperations,
    {} as ExternalIssueOperations,
    {} as ExternalIssueImportOperations,
  )
  const definition = definitions.get(TASK_TOOL_NAME)
  assert.ok(definition !== undefined, 'superagent_task is registered')
  return definition
}

function registeredTaskTool(preference: 'en' | 'zh' = 'en'): ToolDefinition {
  return registeredTaskDefinition({} as TaskOperations, {} as TaskWorktreeOperations, preference)
}

function taskParameters(definition: ToolDefinition): TaskParameters {
  return definition.parameters as TaskParameters
}

test('the set_execution state schema includes draft and excludes the cancel-only dropped state', () => {
  const definition = registeredTaskTool('en')
  const state = taskParameters(definition).properties?.state
  assert.ok(state !== undefined, 'set_execution has a state parameter')
  assert.equal(state.type, 'string')
  assert.deepEqual(state.enum, [...EXECUTION_STATES].filter(value => value !== 'dropped'))
  assert.equal((state.enum as readonly string[] | undefined)?.includes('dropped'), false,
    'dropped is created only by the human cancel action, never by set_execution')
  assert.equal(state.enum?.[0], 'draft', 'draft is the first public execution state')
  assert.match(state.description ?? '', /draft/i)
  assert.match(state.description ?? '', /pending/i)

  assert.deepEqual(
    validateJsonSchemaValue(definition.parameters, {
      action: 'set_execution',
      feature: 'demo',
      task: 'demo/01',
      state: 'draft',
    }),
    [],
    'the public schema accepts a set_execution state of draft',
  )
  assert.ok(
    validateJsonSchemaValue(definition.parameters, {
      action: 'set_execution',
      feature: 'demo',
      task: 'demo/01',
      state: 'something-else',
    }).length > 0,
    'an unknown set_execution state is rejected by the public schema',
  )
})

test('the Chinese set_execution state description says draft is finalised to pending', () => {
  const definition = registeredTaskTool('zh')
  const state = taskParameters(definition).properties?.state
  assert.ok(state !== undefined)
  assert.match(state.description ?? '', /draft/)
  assert.match(state.description ?? '', /pending/)
  assert.match(state.description ?? '', /定稿/)
})


function taskView(execution: string): TaskView {
  return {
    id: 'demo/10',
    feature: 'demo',
    number: '10',
    title: 'Build widget',
    file: '.scratch/demo/issues/10-build-widget.md',
    execution,
    worker: 'none',
    reportsSummary: 'none',
    blockedBy: 'None',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'ineligible',
    ready: false,
    reasons: [],
    errors: [],
    stage: 'ended',
  }
}

function toolExec(): Parameters<ToolDefinition['execute']>[1] {
  return { agent: { session: {} }, signal: new AbortController().signal } as unknown as Parameters<ToolDefinition['execute']>[1]
}

function cleanupResult(changed: boolean): TaskWorktreeResult {
  return {
    workspace: '/workspace',
    feature: 'demo',
    taskId: 'demo/10',
    taskRoot: '/workspace/.scratch/demo/worktrees/10-build-widget',
    branch: 'task/demo/10-build-widget',
    changed,
    repos: [{
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      worktreePath: '/workspace/.scratch/demo/worktrees/10-build-widget/repo-a',
      branch: 'task/demo/10-build-widget',
      status: changed ? 'removed' : 'absent',
    }],
  }
}

function mutation(execution: string, changed = true): TaskMutationResult {
  return {
    workspace: '/workspace',
    feature: 'demo',
    task: taskView(execution),
    changed,
  }
}

interface CleanupOutcome {
  changed?: boolean
  taskRoot?: string
  branch?: string
  error?: string
  repos?: Array<{ repo: string; status: string }>
}

test('set_execution done attempts the task worktree cleanup and reports its result', async () => {
  const calls: Array<{ agent: unknown; feature: string; task: string }> = []
  const operations = {
    setExecution: async () => mutation('done'),
  } as unknown as TaskOperations
  const worktrees = {
    cleanup: async (input: { agent: unknown; feature: string; task: string }) => {
      calls.push({ agent: input.agent, feature: input.feature, task: input.task })
      return cleanupResult(true)
    },
  } as unknown as TaskWorktreeOperations
  const definition = registeredTaskDefinition(operations, worktrees)
  const value = await definition.execute({
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/10',
    state: 'done',
  }, toolExec()) as { message: string; changed: boolean; cleanup?: CleanupOutcome }

  assert.equal(calls.length, 1, 'a done transition asks for exactly one cleanup attempt')
  assert.equal(calls[0]?.feature, 'demo')
  assert.equal(calls[0]?.task, 'demo/10')
  assert.equal(calls[0]?.agent !== undefined, true)
  assert.equal(value.changed, true)
  assert.equal(value.cleanup?.changed, true)
  assert.equal(value.cleanup?.error, undefined)
  assert.deepEqual(value.cleanup?.repos?.map(repo => repo.status), ['removed'])
  assert.match(value.message, /Task worktrees and task branches were cleaned up/)
})

test('a cleanup refusal after set_execution done keeps the done result and reports the reason', async () => {
  const operations = {
    setExecution: async () => mutation('done'),
  } as unknown as TaskOperations
  const worktrees = {
    cleanup: async () => {
      throw new Error('Task branch task/demo/10-build-widget still has commits not contained in the requirement worktree HEAD.')
    },
  } as unknown as TaskWorktreeOperations
  const definition = registeredTaskDefinition(operations, worktrees)
  const value = await definition.execute({
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/10',
    state: 'done',
  }, toolExec()) as { message: string; changed: boolean; cleanup?: CleanupOutcome }

  assert.equal(value.changed, true, 'the successful set_execution is not undone by the cleanup failure')
  assert.equal(value.cleanup?.changed, false)
  assert.match(value.cleanup?.error ?? '', /not contained in the requirement worktree HEAD/)
  assert.match(value.message, /Cleanup did not remove the scene/)
  assert.match(value.message, /not contained in the requirement worktree HEAD/)
})

test('set_execution to a non-done state never attempts a cleanup', async () => {
  let cleanupCalls = 0
  const operations = {
    setExecution: async () => mutation('review'),
  } as unknown as TaskOperations
  const worktrees = {
    cleanup: async () => {
      cleanupCalls += 1
      return cleanupResult(false)
    },
  } as unknown as TaskWorktreeOperations
  const definition = registeredTaskDefinition(operations, worktrees)
  const value = await definition.execute({
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/10',
    state: 'review',
  }, toolExec()) as { message: string; cleanup?: CleanupOutcome }

  assert.equal(cleanupCalls, 0, 'no cleanup is attempted unless the ticket is done')
  assert.equal(value.cleanup, undefined)
})
