import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { TASK_TOOL_DESCRIPTION_ZH, TASK_TOOL_NAME, registerTaskTools } from '../src/task-tools.js'
import { EXECUTION_STATES } from '../src/task-tickets.js'
import type {
  LateDependencyHint,
  TaskBugReportResult,
  TaskHumanDecisionResult,
  TaskMutationResult,
  TaskOperations,
  TaskView,
} from '../src/task-operations.js'
import type { TaskWorktreeOperations, TaskWorktreeResult } from '../src/task-worktree-operations.js'
import type { TaskIntegrationOperations } from '../src/task-integration-operations.js'
import type { ExternalIssueOperations } from '../src/external-issue-operations.js'
import type { ExternalIssueImportOperations } from '../src/external-issue-import-operations.js'
import type { HumanDecisionOption } from '../src/human-decisions.js'

interface StateSchema {
  type?: string
  enum?: string[]
  description?: string
  items?: StateSchema
  properties?: Record<string, StateSchema>
  additionalProperties?: boolean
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


test('the English superagent_task evidence copy and tool description state the verification layers', () => {
  const definition = registeredTaskTool('en')
  const evidence = taskParameters(definition).properties?.evidence?.description ?? ''
  assert.match(evidence, /Verification layers/)
  assert.match(evidence, /build/)
  assert.match(evidence, /tests relevant to the change/)
  assert.match(evidence, /do not repeat that repository's full verification/)
  assert.match(evidence, /verify config/)
  assert.match(evidence, /closeout/)
  assert.match(definition.description, /Verification layers/)
  assert.match(definition.description, /Worker runs only the tests relevant to its change plus build\/typecheck/)
  assert.match(definition.description, /Host runs full verification per verify config after integration/)
  assert.match(definition.description, /closeout/)
})

test('the Chinese superagent_task evidence copy and tool description state the verification layers', () => {
  const definition = registeredTaskTool('zh')
  const evidence = taskParameters(definition).properties?.evidence?.description ?? ''
  assert.match(evidence, /验证分层/)
  assert.match(evidence, /build/)
  assert.match(evidence, /与改动相关的测试/)
  assert.match(evidence, /不要重复跑该仓库的全量验证/)
  assert.match(evidence, /verify/)
  assert.match(evidence, /closeout/)
  assert.match(definition.description, /验证分层/)
  assert.equal(definition.description, TASK_TOOL_DESCRIPTION_ZH)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /Worker 只跑与改动相关的测试和 build\/typecheck/)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /Host 按 verify 配置在集成后跑全量验证/)
  assert.match(TASK_TOOL_DESCRIPTION_ZH, /closeout/)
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

function bugReportResult(lateDependencyHints: LateDependencyHint[]): TaskBugReportResult {
  return {
    workspace: '/workspace',
    feature: 'demo',
    task: { ...taskView('draft'), id: 'demo/13', number: '13', title: 'Host fixture fails' },
    changed: true,
    file: '.scratch/demo/issues/13-host-fixture-fails.md',
    matches: [],
    experience: [],
    experienceHint: '',
    lateDependencyHints,
  }
}

test('report_bug carries the read-only late-dependency hint in its result and message only when candidates exist', async () => {
  const hint: LateDependencyHint = {
    newTicket: 'demo/13',
    candidates: [{
      id: 'demo/12',
      title: '回归与验收',
      execution: 'pending',
      file: '.scratch/demo/issues/12-task.md',
    }],
    hint: 'Late-dependency check (read-only): 1 unfinished regression/acceptance ticket does not list '
      + 'the new ticket demo/13 in Blocked by yet. Add demo/13 to its Blocked by by hand; nothing was '
      + 'changed automatically:\n- demo/12 "回归与验收" (execution=pending) — add demo/13 to its Blocked by',
  }
  const args = {
    action: 'report_bug',
    feature: 'demo',
    title: 'Host fixture fails',
    phenomenon: 'The existing host fixture stops matching.',
    reproduction: '1) run the host test 2) observe the mismatch',
    expected: 'The fixture keeps matching.',
    actual: 'The fixture fails.',
    regressionOf: '无',
    discoverySource: 'a user report on 2026-12-22',
  }

  const withHintDefinition = registeredTaskDefinition(
    { reportBug: async () => bugReportResult([hint]) } as unknown as TaskOperations,
    {} as TaskWorktreeOperations,
  )
  const withHint = await withHintDefinition.execute(args, toolExec()) as {
    message: string
    lateDependencyHints: LateDependencyHint[]
  }
  assert.ok(withHint.message.includes(hint.hint), 'the read-only reminder is appended to the tool message')
  assert.match(withHint.message, /Created bug ticket demo\/13/)
  assert.deepEqual(withHint.lateDependencyHints, [hint])
  assert.deepEqual(validateJsonSchemaValue(withHintDefinition.output.schema, withHint), [])

  const withoutHintDefinition = registeredTaskDefinition(
    { reportBug: async () => bugReportResult([]) } as unknown as TaskOperations,
    {} as TaskWorktreeOperations,
  )
  const silent = await withoutHintDefinition.execute(args, toolExec()) as {
    message: string
    lateDependencyHints: LateDependencyHint[]
  }
  assert.deepEqual(silent.lateDependencyHints, [], 'no candidate is an empty list')
  assert.equal(silent.message.includes('Late-dependency'), false, 'no candidate adds no message text')
  assert.equal(silent.message.includes(hint.hint), false)
  assert.ok(silent.message.endsWith('No near-duplicate tickets were found.'))
  assert.deepEqual(validateJsonSchemaValue(withoutHintDefinition.output.schema, silent), [])
})

function humanDecisionResult(): TaskHumanDecisionResult {
  return {
    workspace: '/workspace',
    feature: 'demo',
    task: taskView('needs-decision'),
    decision: {
      id: 'hd-0123456789abcdef01234567',
      workspace: '/workspace',
      feature: 'demo',
      task: 'demo/10',
      title: 'Choose the write scope',
      decide: 'Allow src/outside-scope.ts?',
      whyNow: 'The ticket stopped because the write scope is too narrow.',
      recommendation: 'Widen the write scope and rerun the ticket.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
      source: { kind: 'needs-decision', task: 'demo/10' },
      details: { execution: 'needs-decision' },
      version: 1,
      createdAt: '2026-12-29T10:00:00.000Z',
      updatedAt: '2026-12-29T10:00:00.000Z',
    },
    sourceKind: 'needs-decision',
    created: true,
    versionChanged: true,
    changed: true,
  }
}

function conversationDecisionResult(): TaskHumanDecisionResult {
  return {
    workspace: '/workspace',
    feature: 'demo',
    sourceKind: 'conversation',
    decision: {
      id: 'hd-conv0123456789abcdef0123',
      workspace: '/workspace',
      feature: 'demo',
      topic: 'open-repair-ticket',
      title: 'Open a separate repair ticket?',
      decide: 'Should this acceptance fix become its own repair ticket?',
      whyNow: 'The repair would touch the integration script, outside this feature.',
      recommendation: 'Open one repair ticket and keep this feature closed.',
      howToReply: 'Reply 1 to open it / 2 to skip it / 3 to hold.',
      source: { kind: 'conversation', topic: 'open-repair-ticket' },
      details: { note: 'The repair touches the integration script.' },
      version: 1,
      createdAt: '2026-12-29T10:00:00.000Z',
      updatedAt: '2026-12-29T10:00:00.000Z',
    },
    created: true,
    versionChanged: true,
    changed: true,
  }
}

/** Two concrete choices for a ticket escalation, in the shared 07 shape. */
const DECISION_OPTIONS: HumanDecisionOption[] = [
  { id: 'widen-scope', label: 'Widen the write scope', role: 'act', consequence: 'Allow src/outside-scope.ts and rerun the ticket.' },
  { id: 'keep-scope', label: 'Keep the current scope', role: 'hold' },
]

/** Three concrete choices for a conversation question, in the shared 07 shape. */
const CONVERSATION_OPTIONS: HumanDecisionOption[] = [
  { id: 'open-repair', label: 'Open a separate repair ticket', role: 'act', consequence: 'Track the integration fix in its own ticket.' },
  { id: 'skip-repair', label: 'Keep this feature closed', role: 'decline' },
  { id: 'hold', label: 'Leave it for now', role: 'hold' },
]

test('request_human_decision is a documented action with the four required lines', () => {
  for (const preference of ['en', 'zh'] as const) {
    const definition = registeredTaskTool(preference)
    const properties = taskParameters(definition).properties ?? {}
    assert.ok(properties.action?.enum?.includes('request_human_decision'),
      `${preference}: the action enum exposes the DL escalation entry`)
    assert.match(definition.description, /request_human_decision/u)
    for (const field of ['decide', 'whyNow', 'recommendation', 'howToReply'] as const) {
      assert.equal(properties[field]?.type, 'string', `${preference}: ${field} is a string parameter`)
      assert.ok((properties[field]?.description ?? '').trim() !== '', `${preference}: ${field} is documented`)
    }
    assert.match(properties.title?.description ?? '', /request_human_decision/u)
    for (const field of ['topic', 'detail'] as const) {
      assert.equal(properties[field]?.type, 'string', `${preference}: ${field} is a string parameter`)
      assert.ok((properties[field]?.description ?? '').trim() !== '', `${preference}: ${field} is documented`)
    }
    assert.equal(properties.options?.type, 'array', `${preference}: options is an optional array parameter`)
    assert.equal(properties.options?.items?.type, 'object', `${preference}: each option is an object`)
    const optionProperties = properties.options?.items?.properties ?? {}
    assert.deepEqual(
      Object.keys(optionProperties).sort(),
      ['consequence', 'id', 'label', 'role'],
      `${preference}: an option carries id, label, role and optional consequence`,
    )
    assert.deepEqual(optionProperties.role?.enum, ['act', 'decline', 'hold'],
      `${preference}: option roles map to the existing three callback semantics`)
    for (const field of ['id', 'label', 'role', 'consequence'] as const) {
      assert.ok((optionProperties[field]?.description ?? '').trim() !== '',
        `${preference}: option.${field} is documented`)
    }
    assert.equal(properties.recommendedOptionId?.type, 'string',
      `${preference}: recommendedOptionId is an optional string parameter`)
    assert.ok((properties.recommendedOptionId?.description ?? '').trim() !== '',
      `${preference}: recommendedOptionId is documented`)
    assert.match(properties.topic?.description ?? '', /request_human_decision/u)
    assert.match(properties.detail?.description ?? '', /see-details|详情/u)
    assert.deepEqual(
      validateJsonSchemaValue(definition.parameters, {
        action: 'request_human_decision',
        feature: 'demo',
        task: 'demo/10',
        title: 'Choose the write scope',
        decide: 'Allow src/outside-scope.ts?',
        whyNow: 'The ticket stopped.',
        recommendation: 'Widen the scope.',
        howToReply: 'Reply 1 or 2.',
      }),
      [],
      `${preference}: the public schema accepts the escalation input`,
    )
    assert.deepEqual(
      validateJsonSchemaValue(definition.parameters, {
        action: 'request_human_decision',
        feature: 'demo',
        topic: 'open-repair-ticket',
        title: 'Open a separate repair ticket?',
        decide: 'Should this become its own repair ticket?',
        whyNow: 'The repair touches another feature.',
        recommendation: 'Open one repair ticket.',
        howToReply: 'Reply 1 to open it / 2 to skip it.',
        detail: 'The repair touches the integration script.',
      }),
      [],
      `${preference}: the public schema accepts the conversation form`,
    )
    assert.deepEqual(
      validateJsonSchemaValue(definition.parameters, {
        action: 'request_human_decision',
        feature: 'demo',
        task: 'demo/10',
        title: 'Widen the write scope for demo/10?',
        decide: 'Allow src/outside-scope.ts?',
        whyNow: 'The ticket stopped.',
        recommendation: 'Widen the scope.',
        howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
        options: DECISION_OPTIONS,
        recommendedOptionId: 'widen-scope',
      }),
      [],
      `${preference}: the public schema accepts structured options and a recommendation on a ticket question`,
    )
    assert.deepEqual(
      validateJsonSchemaValue(definition.parameters, {
        action: 'request_human_decision',
        feature: 'demo',
        topic: 'open-repair-ticket',
        title: 'Open a separate repair ticket?',
        decide: 'Should this become its own repair ticket?',
        whyNow: 'The repair touches another feature.',
        recommendation: 'Open one repair ticket.',
        howToReply: 'Reply 1 to open it / 2 to skip it / 3 to hold.',
        options: CONVERSATION_OPTIONS,
        recommendedOptionId: 'open-repair',
      }),
      [],
      `${preference}: the public schema accepts structured options and a recommendation on a conversation question`,
    )
    assert.ok(
      validateJsonSchemaValue(definition.parameters, {
        action: 'request_human_decision',
        feature: 'demo',
        task: 'demo/10',
        title: 'Widen the scope?',
        decide: 'Allow it?',
        whyNow: 'Now.',
        recommendation: 'Widen it.',
        howToReply: 'Reply 1 or 2.',
        options: [{ id: 'only-one', label: 'Only one option', role: 'approve' }],
      }).length > 0,
      `${preference}: the public schema rejects an invalid role and an option object missing its required fields`,
    )
  }
})

test('the Chinese request_human_decision copy names the four lines and the no-state-change promise', () => {
  const definition = registeredTaskTool('zh')
  const properties = taskParameters(definition).properties ?? {}
  for (const field of ['decide', 'whyNow', 'recommendation', 'howToReply'] as const) {
    assert.match(properties[field]?.description ?? '', /四行/u, `${field} is described in Chinese`)
  }
  assert.match(properties.decide?.description ?? '', /要你决定什么/u)
  assert.match(properties.whyNow?.description ?? '', /为什么现在需要你/u)
  assert.match(properties.recommendation?.description ?? '', /我的建议/u)
  assert.match(properties.howToReply?.description ?? '', /你可以怎么回/u)
  assert.match(properties.title?.description ?? '', /卡片标题/u)
  assert.match(properties.title?.description ?? '', /直接写出要人决定的问题/u)
  assert.match(properties.options?.description ?? '', /2–3 个/u)
  assert.match(properties.options?.description ?? '', /具体选项/u)
  assert.match(properties.options?.description ?? '', /可选/u)
  assert.match(properties.options?.description ?? '', /四个文本行仍然全部必填/u)
  assert.match(properties.options?.description ?? '', /绝不补造选项/u)
  assert.match(properties.recommendedOptionId?.description ?? '', /推荐项/u)
  assert.match(properties.recommendedOptionId?.description ?? '', /options/u)
  assert.match(properties.howToReply?.description ?? '', /即使提供了结构化选项也仍然必填/u)
  assert.match(definition.description, /直接写出要人决定的问题/u)
  assert.match(definition.description, /2–3 个具体选项/u)
  assert.match(definition.description, /推荐项 recommendedOptionId|recommendedOptionId（推荐项的 id/u)
  assert.match(definition.description, /四个文本行仍然全部必填/u)
  assert.match(definition.description, /不提供 options 与推荐项时旧调用照常有效/u)
  assert.match(definition.description, /绝不要求或替调用方补造选项/u)
  assert.match(definition.description, /标题、四行、结构化选项或推荐项变化才再发一条/u)
  assert.match(definition.description, /不改变票的执行状态/u)
  assert.match(definition.description, /Worker 报 needs-decision/u)
  assert.match(definition.description, /会话里拍板/u)
  assert.match(definition.description, /只在对话里说一遍不会发飞书/u)
  assert.match(definition.description, /运行授权、needs-decision 票、重大修复请求等持久人类决定仍走这条入口或现有的飞书授权卡\/决策卡与总控/u,
    'request_human_decision is scoped to persistent human decisions with the existing Feishu cards and controller')
  assert.match(definition.description, /显式决策提问双通道/u,
    'the description names the explicit decision question dual channel for real-time DL decisions')
  assert.match(definition.description, /原生 ask_user_question/u)
  assert.match(definition.description, /\[DL-DECISION\]/u)
  assert.match(definition.description, /定稿、重定稿、改范围/u,
    'the description names finalisation, re-finalisation and scope change as real-time decisions')
  assert.match(definition.description, /「定稿」「先放着」/u,
    'the finalisation question offers 定稿 and 先放着')
  assert.match(definition.description, /只有用户明确选择或回答「定稿」后才用 set_execution 把票改为 pending/u,
    'only an explicit 定稿 choice or answer lets set_execution move tickets to pending')
  assert.match(definition.description, /拆票\/建票确认、选择「先放着」、沉默、跳过或时间流逝都不算同意/u,
    'ticket confirmations, 先放着, silence, skip and time passing are not consent')
  assert.match(definition.description, /定稿只把 draft 推为 pending，与运行授权分开/u,
    'finalising is separate from run authorization')
  assert.match(definition.description, /不并入 \/workspace-dispatch、派发选择或运行授权问题/u,
    'the finalisation question does not merge /workspace-dispatch or authorization questions')
  assert.doesNotMatch(definition.description, /唯一的人类升级入口|唯一的人类升级/u,
    'request_human_decision is no longer described as the only human escalation entry')
  assert.doesNotMatch(definition.description, /凡需要人在会话里拍板的事都必须走这个入口/u,
    'not every question a person settles in the session is forced through request_human_decision')
})

test('the English superagent_task description distinguishes persistent decisions from marked real-time decision questions', () => {
  const definition = registeredTaskTool('en')
  assert.match(definition.description, /explicit durable human-decision entry/u)
  assert.match(definition.description, /run authorization, a major repair request/u)
  assert.match(definition.description, /not the only|not the sole|is not the only/u)
  assert.match(definition.description, /real-time decision question/u)
  assert.match(definition.description, /dual channel/u)
  assert.match(definition.description, /\[DL-DECISION\]/u)
  assert.match(definition.description, /Finalise option/u)
  assert.match(definition.description, /Leave-for-now/u)
  assert.match(definition.description, /separate from run authorization/u)
  assert.match(definition.description, /never includes \/workspace-dispatch, a dispatch choice, or an authorization question/u)
  assert.doesNotMatch(definition.description, /only human escalation/u)
  assert.doesNotMatch(definition.description, /every question a person must settle in the session has to go through this entry/u)
  const properties = taskParameters(definition).properties ?? {}
  assert.match(properties.title?.description ?? '', /card title of a request_human_decision/u)
  assert.match(properties.title?.description ?? '', /directly states the question the person must decide/u)
  assert.match(properties.options?.description ?? '', /2-3 concrete options/u)
  assert.match(properties.options?.description ?? '', /Optional structured choices/u)
  assert.match(properties.options?.description ?? '', /four lines stay mandatory/u)
  assert.match(properties.options?.description ?? '', /never invent choices/u)
  assert.match(properties.recommendedOptionId?.description ?? '', /recommended/u)
  assert.match(properties.recommendedOptionId?.description ?? '', /request_human_decision\.options/u)
  assert.match(properties.howToReply?.description ?? '', /stays mandatory when structured options are provided/u)
  assert.match(definition.description, /title that directly states the question the person must decide/u)
  assert.match(definition.description, /optional structured options \(2-3 concrete choices/u)
  assert.match(definition.description, /recommendedOptionId/u)
  assert.match(definition.description, /four lines stay mandatory with or without options/u)
  assert.match(definition.description, /omitting options and the recommendation keeps the old call valid/u)
  assert.match(definition.description, /never asks you to invent choices/u)
  assert.match(definition.description, /a changed title, line, option or recommendation sends one new message/u)
})

test('report_bug tells the Domain Lead to use the marked explicit decision question before finalising to pending', async () => {
  const definition = registeredTaskDefinition(
    { reportBug: async () => bugReportResult([]) } as unknown as TaskOperations,
    {} as TaskWorktreeOperations,
  )
  const value = await definition.execute({
    action: 'report_bug',
    feature: 'demo',
    title: 'Host fixture fails',
    phenomenon: 'The existing host fixture stops matching.',
    reproduction: '1) run the host test 2) observe the mismatch',
    expected: 'The fixture keeps matching.',
    actual: 'The fixture fails.',
    regressionOf: '无',
    discoverySource: 'a user report on 2026-12-22',
  }, toolExec()) as { message: string }
  assert.match(value.message, /stays draft until the human explicitly says 「定稿」/)
  assert.match(value.message, /ask the human whether demo\/13 is OK to finalise/u)
  assert.match(value.message, /ask_user_question card whose header carries \[DL-DECISION\]/u)
  assert.match(value.message, /「定稿」 and 「先放着」/u)
  assert.match(value.message, /only after the human explicitly selects or answers 「定稿」/u)
  assert.match(value.message, /superagent_task action set_execution with task demo\/13 and state pending/u)
  assert.match(value.message, /does not authorize a run/u)
  assert.match(value.message, /do not present \/workspace-dispatch as the next step until it is pending/u)
})

test('request_human_decision forwards the written text and returns the record without a ticket change', async () => {
  const calls: Array<Record<string, unknown>> = []
  const operations = {
    async requestHumanDecision(input: Record<string, unknown>) {
      calls.push(input)
      return humanDecisionResult()
    },
  } as unknown as TaskOperations
  const definition = registeredTaskDefinition(operations, {} as TaskWorktreeOperations)
  const value = await definition.execute({
    action: 'request_human_decision',
    feature: 'demo',
    task: 'demo/10',
    title: 'Choose the write scope',
    decide: 'Allow src/outside-scope.ts?',
    whyNow: 'The ticket stopped because the write scope is too narrow.',
    recommendation: 'Widen the write scope and rerun the ticket.',
    howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
  }, toolExec()) as {
    message: string
    changed: boolean
    task: TaskView
    humanDecision: Record<string, unknown>
  }

  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.feature, 'demo')
  assert.equal(calls[0]?.task, 'demo/10')
  assert.equal(calls[0]?.decide, 'Allow src/outside-scope.ts?')
  assert.equal(calls[0]?.whyNow, 'The ticket stopped because the write scope is too narrow.')
  assert.equal(calls[0]?.recommendation, 'Widen the write scope and rerun the ticket.')
  assert.equal(calls[0]?.howToReply, 'Reply 1 to widen it / 2 to keep it / 3 to hold.')
  assert.equal(Object.hasOwn(calls[0] ?? {}, 'options'), false,
    'a legacy call forwards no options key and is never asked to invent choices')
  assert.equal(Object.hasOwn(calls[0] ?? {}, 'recommendedOptionId'), false)
  assert.equal(value.changed, true)
  assert.equal(value.task.execution, 'needs-decision')
  assert.deepEqual(value.humanDecision, {
    id: 'hd-0123456789abcdef01234567',
    version: 1,
    sourceKind: 'needs-decision',
    task: 'demo/10',
    title: 'Choose the write scope',
    decide: 'Allow src/outside-scope.ts?',
    whyNow: 'The ticket stopped because the write scope is too narrow.',
    recommendation: 'Widen the write scope and rerun the ticket.',
    howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    created: true,
    versionChanged: true,
  })
  assert.equal(Object.hasOwn(value.humanDecision, 'options'), false,
    'the legacy readback keeps its exact old shape without fabricated options')
  assert.equal(Object.hasOwn(value.humanDecision, 'recommendedOptionId'), false)
  assert.match(value.message, /Created human decision request/u)
  assert.match(value.message, /execution stays needs-decision/u)
  assert.deepEqual(validateJsonSchemaValue(definition.output.schema, value), [])
})

test('request_human_decision refuses to run without its written text', async () => {
  const definition = registeredTaskDefinition(
    { requestHumanDecision: async () => humanDecisionResult() } as unknown as TaskOperations,
    {} as TaskWorktreeOperations,
  )
  await assert.rejects(
    () => definition.execute({ action: 'request_human_decision', feature: 'demo', task: 'demo/10' }, toolExec()),
    /title is required for request_human_decision/u,
  )
  await assert.rejects(
    () => definition.execute({
      action: 'request_human_decision',
      feature: 'demo',
      task: 'demo/10',
      title: 'Choose',
    }, toolExec()),
    /decide is required for request_human_decision/u,
  )
  await assert.rejects(
    () => definition.execute({
      action: 'request_human_decision',
      feature: 'demo',
      task: 'demo/10',
      title: 'Choose',
      decide: 'Allow it?',
      whyNow: 'The ticket stopped.',
      recommendation: 'Widen it.',
      options: DECISION_OPTIONS,
      recommendedOptionId: 'widen-scope',
    }, toolExec()),
    /howToReply is required for request_human_decision/u,
    'structured options never replace the four mandatory lines',
  )
})

test('request_human_decision forwards a conversation question without any ticket', async () => {
  const calls: Array<Record<string, unknown>> = []
  const operations = {
    async requestHumanDecision(input: Record<string, unknown>) {
      calls.push(input)
      return conversationDecisionResult()
    },
  } as unknown as TaskOperations
  const definition = registeredTaskDefinition(operations, {} as TaskWorktreeOperations)
  const value = await definition.execute({
    action: 'request_human_decision',
    feature: 'demo',
    topic: 'open-repair-ticket',
    title: 'Open a separate repair ticket?',
    decide: 'Should this acceptance fix become its own repair ticket?',
    whyNow: 'The repair would touch the integration script, outside this feature.',
    recommendation: 'Open one repair ticket and keep this feature closed.',
    howToReply: 'Reply 1 to open it / 2 to skip it / 3 to hold.',
    detail: 'The repair touches the integration script.',
  }, toolExec()) as {
    message: string
    task?: TaskView
    humanDecision: Record<string, unknown>
  }

  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.feature, 'demo')
  assert.equal('task' in (calls[0] ?? {}), false, 'no ticket id is forwarded for a conversation question')
  assert.equal(calls[0]?.topic, 'open-repair-ticket')
  assert.equal(calls[0]?.detail, 'The repair touches the integration script.')
  assert.equal(value.task, undefined, 'the tool returns no Task view')
  assert.equal(value.humanDecision.sourceKind, 'conversation')
  assert.equal(value.humanDecision.task, undefined)
  assert.equal(value.humanDecision.topic, 'open-repair-ticket')
  assert.match(value.message, /conversation topic/u)
  assert.match(value.message, /ordinary conversation text does not/u)
  assert.deepEqual(validateJsonSchemaValue(definition.output.schema, value), [])
})

test('request_human_decision forwards structured options and the recommendation for both entries and reads them back', async () => {
  const calls: Array<Record<string, unknown>> = []
  const ticketOptions: HumanDecisionOption[] = DECISION_OPTIONS
  const conversationOptions: HumanDecisionOption[] = CONVERSATION_OPTIONS
  const operations = {
    async requestHumanDecision(input: Record<string, unknown>) {
      calls.push(input)
      if (input.task !== undefined) {
        const base = humanDecisionResult()
        return {
          ...base,
          decision: {
            ...base.decision,
            options: ticketOptions,
            recommendedOptionId: 'widen-scope',
          },
        }
      }
      const base = conversationDecisionResult()
      return {
        ...base,
        decision: {
          ...base.decision,
          options: conversationOptions,
          recommendedOptionId: 'open-repair',
        },
      }
    },
  } as unknown as TaskOperations
  const definition = registeredTaskDefinition(operations, {} as TaskWorktreeOperations)

  const ticketText = {
    action: 'request_human_decision',
    feature: 'demo',
    task: 'demo/10',
    title: 'Widen the write scope for demo/10?',
    decide: 'Allow src/outside-scope.ts?',
    whyNow: 'The ticket stopped because the write scope is too narrow.',
    recommendation: 'Widen the write scope and rerun the ticket.',
    howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
  }
  const ticketValue = await definition.execute({
    ...ticketText,
    options: DECISION_OPTIONS,
    recommendedOptionId: 'widen-scope',
  }, toolExec()) as {
    humanDecision: Record<string, unknown>
    task: TaskView
  }
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]?.options, DECISION_OPTIONS, 'the ticket form forwards options unchanged')
  assert.equal(calls[0]?.recommendedOptionId, 'widen-scope')
  assert.deepEqual(ticketValue.humanDecision.options, DECISION_OPTIONS, 'the tool reads the saved options back')
  assert.equal(ticketValue.humanDecision.recommendedOptionId, 'widen-scope')
  assert.equal(ticketValue.task.execution, 'needs-decision', 'options never change the execution state')
  assert.deepEqual(validateJsonSchemaValue(definition.output.schema, ticketValue), [])

  const conversationValue = await definition.execute({
    action: 'request_human_decision',
    feature: 'demo',
    topic: 'open-repair-ticket',
    title: 'Open a separate repair ticket?',
    decide: 'Should this acceptance fix become its own repair ticket?',
    whyNow: 'The repair would touch the integration script, outside this feature.',
    recommendation: 'Open one repair ticket and keep this feature closed.',
    howToReply: 'Reply 1 to open it / 2 to skip it / 3 to hold.',
    options: CONVERSATION_OPTIONS,
    recommendedOptionId: 'open-repair',
  }, toolExec()) as {
    humanDecision: Record<string, unknown>
    task?: TaskView
  }
  assert.equal(calls.length, 2)
  assert.equal('task' in (calls[1] ?? {}), false, 'a conversation question still belongs to no ticket')
  assert.deepEqual(calls[1]?.options, CONVERSATION_OPTIONS,
    'the topic-only form forwards its three options unchanged')
  assert.equal(calls[1]?.recommendedOptionId, 'open-repair')
  assert.deepEqual(conversationValue.humanDecision.options, CONVERSATION_OPTIONS)
  assert.equal(conversationValue.humanDecision.recommendedOptionId, 'open-repair')
  assert.equal(conversationValue.task, undefined)
  assert.deepEqual(validateJsonSchemaValue(definition.output.schema, conversationValue), [])
})

test('request_human_decision refuses a mixed or missing identity', async () => {
  const definition = registeredTaskDefinition(
    { requestHumanDecision: async () => humanDecisionResult() } as unknown as TaskOperations,
    {} as TaskWorktreeOperations,
  )
  const text = {
    title: 'A decision',
    decide: 'Decide this.',
    whyNow: 'It is needed now.',
    recommendation: 'Do the safe thing.',
    howToReply: 'Reply 1 or 2.',
  }
  await assert.rejects(
    () => definition.execute({ action: 'request_human_decision', feature: 'demo', ...text }, toolExec()),
    /task or topic is required for request_human_decision/u,
  )
  await assert.rejects(
    () => definition.execute({
      action: 'request_human_decision',
      feature: 'demo',
      task: 'demo/10',
      topic: 'open-repair-ticket',
      ...text,
    }, toolExec()),
    /takes either task or topic, not both/u,
  )
})
