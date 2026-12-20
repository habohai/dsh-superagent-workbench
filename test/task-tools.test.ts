import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { TASK_TOOL_NAME, registerTaskTools } from '../src/task-tools.js'
import { EXECUTION_STATES } from '../src/task-tickets.js'
import type { TaskOperations } from '../src/task-operations.js'
import type { TaskWorktreeOperations } from '../src/task-worktree-operations.js'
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
function registeredTaskTool(preference: 'en' | 'zh' = 'en'): ToolDefinition {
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
    {} as TaskOperations,
    {} as TaskWorktreeOperations,
    {} as TaskIntegrationOperations,
    {} as ExternalIssueOperations,
    {} as ExternalIssueImportOperations,
  )
  const definition = definitions.get(TASK_TOOL_NAME)
  assert.ok(definition !== undefined, 'superagent_task is registered')
  return definition
}

function taskParameters(definition: ToolDefinition): TaskParameters {
  return definition.parameters as TaskParameters
}

test('the set_execution state schema includes draft and matches the execution states', () => {
  const definition = registeredTaskTool('en')
  const state = taskParameters(definition).properties?.state
  assert.ok(state !== undefined, 'set_execution has a state parameter')
  assert.equal(state.type, 'string')
  assert.deepEqual(state.enum, [...EXECUTION_STATES])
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
