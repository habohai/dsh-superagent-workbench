import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import {
  createExternalIssueCloseOperations,
  externalIssueKey,
} from '../src/external-issue-operations.js'
import type {
  ExternalIssueCloseOperations,
  IssueTrackerTransportRequest,
} from '../src/external-issue-operations.js'
import { createFinalReviewOperations } from '../src/final-review-operations.js'
import type { FinalReviewStatusResult } from '../src/final-review-operations.js'
import type { FinalReviewStore } from '../src/final-review.js'
import type { GitRunner } from '../src/git-runner.js'
import type { TaskAppendReportInput, TaskOperations, TaskMutationResult, TaskView } from '../src/task-operations.js'
import type { ExecutionEntry, TicketExternalReference } from '../src/task-tickets.js'
import type { WorkerPolicyRegistry } from '../src/worker-policy.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'
import type { WorkspaceRunStore } from '../src/workspace-run.js'

const GITEE_42: TicketExternalReference = {
  platform: 'gitee',
  ownerRepo: 'acme/widgets',
  number: '42',
  url: 'https://gitee.com/acme/widgets/issues/42',
}

const GITHUB_9: TicketExternalReference = {
  platform: 'github',
  ownerRepo: 'acme/widgets',
  number: '9',
  url: 'https://github.com/acme/widgets/issues/9',
}

function task(overrides: Partial<TaskView> = {}): TaskView {
  const number = overrides.number ?? '01'
  return {
    id: `demo/${number}`,
    feature: 'demo',
    number,
    title: `Task ${number}`,
    file: `.scratch/demo/issues/${number}-task.md`,
    execution: 'done',
    worker: 'none',
    reportsSummary: 'none',
    blockedBy: 'None (can start immediately)',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'not-pending',
    ready: false,
    reasons: [],
    errors: [],
    stage: 'idle',
    ...overrides,
  }
}

function bug(overrides: Partial<TaskView> = {}): TaskView {
  const number = overrides.number ?? '02'
  return task({
    number,
    title: `Bug ${number}`,
    kind: 'bug',
    regressionOf: 'demo/01',
    execution: 'done',
    ...overrides,
  })
}

interface FakeTasks {
  operations: Pick<TaskOperations, 'list' | 'appendReport'>
  current: TaskView[]
}

function fakeTasks(initial: TaskView[], root: string): FakeTasks {
  const current = initial.map(entry => ({
    ...entry,
    externals: [...entry.externals],
    executionEntries: [...entry.executionEntries],
  }))
  const operations: Pick<TaskOperations, 'list' | 'appendReport'> = {
    async list() {
      return {
        workspace: root,
        feature: 'demo',
        tasks: current.map(entry => ({
          ...entry,
          externals: [...entry.externals],
          executionEntries: [...entry.executionEntries],
        })),
      }
    },
    async appendReport(input: TaskAppendReportInput): Promise<TaskMutationResult> {
      const target = current.find(entry => entry.id === input.task
        || entry.number === input.task
        || entry.id === `demo/${input.task}`)
      if (target === undefined) throw new Error(`ticket ${input.task} not found`)
      const existing = target.executionEntries.find(entry => (
        entry.status === input.status
        && entry.worker === (input.worker ?? 'none')
        && (entry.summary ?? '') === (input.summary ?? '')
        && (entry.reference ?? '') === (input.reference ?? '')
      ))
      if (existing !== undefined) {
        return {
          workspace: root,
          feature: 'demo',
          task: target,
          changed: false,
          execution: existing.execution,
        }
      }
      const execution = target.executionEntries.reduce((max, entry) => Math.max(max, entry.execution), 0) + 1
      const entry: ExecutionEntry = {
        execution,
        status: input.status,
        worker: input.worker ?? 'none',
        ...(input.summary === undefined ? {} : { summary: input.summary }),
        ...(input.reference === undefined ? {} : { reference: input.reference }),
        ...(input.artifacts === undefined ? {} : { artifacts: input.artifacts }),
      }
      target.executionEntries = [...target.executionEntries, entry]
      return {
        workspace: root,
        feature: 'demo',
        task: target,
        changed: true,
        execution,
      }
    },
  }
  return { operations, current }
}

interface Harness {
  operations: ReturnType<typeof createFinalReviewOperations>
  tasks: FakeTasks
  requests: IssueTrackerTransportRequest[]
  root: string
}

async function harness(options: {
  tasks: TaskView[]
  respond?: (request: IssueTrackerTransportRequest) => { status: number; body: string }
  resolveToken?: boolean
}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'superagent-closeout-'))
  const tasks = fakeTasks(options.tasks, root)
  const requests: IssueTrackerTransportRequest[] = []
  const close: ExternalIssueCloseOperations = createExternalIssueCloseOperations(
    { get: () => undefined } as unknown as Context,
    {
      workspace: {
        async requireBoundMain() {
          return { workspace: { root } } as never
        },
      },
      tasks: tasks.operations,
      resolveToken: options.resolveToken === false
        ? async () => undefined
        : async () => ({ value: 'secret-token', source: 'test' }),
      transport: async (request) => {
        requests.push(request)
        return options.respond === undefined
          ? { status: 200, body: '{"state":"closed"}' }
          : options.respond(request)
      },
    },
  )
  const operations = createFinalReviewOperations(
    { get: () => undefined, logger: { warn() {} } } as unknown as Context,
    {
      workspace: {
        async requireBoundMain() {
          return { workspace: { root } } as never
        },
      } as unknown as WorkspaceOperations,
      tasks: tasks.operations as unknown as TaskOperations,
      git: { async run() { return { stdout: '', stderr: '' } } } as unknown as GitRunner,
      policies: {} as WorkerPolicyRegistry,
      store: {
        async read() {
          return { version: 1, reviews: {} }
        },
        async run() {
          throw new Error('the closeout tests never record a review')
        },
      } as unknown as FinalReviewStore,
      runStore: {
        async read() {
          return { version: 1, sessions: {}, runs: {} }
        },
        async run() {
          throw new Error('the closeout tests never write run state')
        },
      } as unknown as WorkspaceRunStore,
      externalIssues: close,
    },
  )
  return { operations, tasks, requests, root }
}

function agent(): Agent {
  return { sessionId: 'test-main' } as unknown as Agent
}

async function status(h: Harness): Promise<FinalReviewStatusResult> {
  return await h.operations.status({ agent: agent(), feature: 'demo' })
}

test('the closeout lists unrepaired bugs and closeable external issues', async () => {
  const h = await harness({
    tasks: [
      task({ number: '01', title: 'Save button' }),
      bug({ number: '02', title: 'Crash on save', execution: 'pending', externals: [GITEE_42] }),
      bug({ number: '03', title: 'Wrong label', externals: [GITEE_42, GITHUB_9] }),
      task({ number: '04', title: 'Ordinary task', externals: [GITHUB_9] }),
    ],
  })
  try {
    const result = await status(h)
    assert.deepEqual(result.closeout.unrepairedBugs, [
      { id: 'demo/02', title: 'Crash on save', regressionOf: 'demo/01' },
    ])
    assert.deepEqual(result.closeout.closeableExternalIssues, [
      {
        task: 'demo/03',
        platform: 'gitee',
        ownerRepo: 'acme/widgets',
        number: '42',
        url: 'https://gitee.com/acme/widgets/issues/42',
      },
      {
        task: 'demo/03',
        platform: 'github',
        ownerRepo: 'acme/widgets',
        number: '9',
        url: 'https://github.com/acme/widgets/issues/9',
      },
    ])
    assert.match(result.closeout.message, /Unrepaired bug tickets:/)
    assert.match(result.closeout.message, /demo\/02 — Crash on save \(Regression of demo\/01\)/)
    assert.match(result.closeout.message, /Closeable external issues \(closing requires explicit human authorization; nothing was closed\):/)
    assert.match(result.closeout.message, /demo\/03 — gitee:acme\/widgets#42/)
    assert.equal(result.closeout.message.includes('Blocking'), false)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('nothing is closed before explicit human authorization', async () => {
  const h = await harness({ tasks: [bug({ externals: [GITEE_42] })] })
  try {
    const result = await h.operations.closeIssues({ agent: agent(), feature: 'demo' })
    assert.equal(result.authorized, false)
    assert.equal(result.changed, false)
    assert.deepEqual(result.externalClose.outcomes, [])
    assert.equal(h.requests.length, 0)
    assert.equal(h.tasks.current[0]?.executionEntries.length, 0)
    assert.match(result.message, /requires explicit human authorization/)
    assert.match(result.message, /demo\/02 — gitee:acme\/widgets#42/)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('the authorized batch closes only issues on locally fixed bug tickets', async () => {
  const h = await harness({
    tasks: [
      bug({ number: '02', title: 'Crash on save', externals: [GITEE_42] }),
      bug({ number: '03', title: 'Still broken', execution: 'pending', externals: [GITHUB_9] }),
      task({ number: '04', title: 'Ordinary task', externals: [GITEE_42] }),
    ],
  })
  try {
    const result = await h.operations.closeIssues({
      agent: agent(),
      feature: 'demo',
      closeAllCloseable: true,
    })
    assert.equal(result.authorized, true)
    assert.equal(result.changed, true)
    assert.deepEqual(result.externalClose.outcomes.map(outcome => [outcome.task, outcome.issue, outcome.status]), [
      ['demo/02', 'gitee:acme/widgets#42', 'closed'],
    ])
    assert.equal(h.requests.length, 1)
    assert.equal(h.requests[0]?.method, 'PATCH')
    assert.equal(h.requests[0]?.url, 'https://gitee.com/api/v5/repos/acme/widgets/issues/42')
    assert.deepEqual(JSON.parse(h.requests[0]?.body ?? ''), { state: 'closed' })
    const entries = h.tasks.current[0]?.executionEntries ?? []
    assert.equal(entries.length, 1)
    assert.equal(entries[0]?.status, 'done')
    assert.equal(entries[0]?.reference, 'external-close:gitee:acme/widgets#42')
    assert.match(entries[0]?.summary ?? '', /after explicit human authorization/)

    const refreshed = await status(h)
    assert.deepEqual(refreshed.closeout.closeableExternalIssues, [])
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('explicit selections close only the selected closeable issues', async () => {
  const h = await harness({
    tasks: [bug({ number: '02', externals: [GITEE_42, GITHUB_9] })],
  })
  try {
    const result = await h.operations.closeIssues({
      agent: agent(),
      feature: 'demo',
      issues: [{
        task: 'demo/02',
        platform: 'github',
        ownerRepo: 'acme/widgets',
        number: '9',
      }],
    })
    assert.equal(result.authorized, true)
    assert.equal(h.requests.length, 1)
    assert.equal(h.requests[0]?.url, 'https://api.github.com/repos/acme/widgets/issues/9')
    assert.deepEqual(result.externalClose.outcomes.map(outcome => outcome.issue), ['github:acme/widgets#9'])
    const refreshed = await status(h)
    assert.deepEqual(
      refreshed.closeout.closeableExternalIssues.map(issue => externalIssueKey(issue)),
      ['gitee:acme/widgets#42'],
    )
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a selected issue on an unrepaired bug ticket is skipped and never closed', async () => {
  const h = await harness({
    tasks: [bug({ number: '02', execution: 'review', externals: [GITEE_42] })],
  })
  try {
    const result = await h.operations.closeIssues({
      agent: agent(),
      feature: 'demo',
      issues: [{
        task: 'demo/02',
        platform: 'gitee',
        ownerRepo: 'acme/widgets',
        number: '42',
      }],
    })
    assert.equal(result.authorized, true)
    assert.equal(h.requests.length, 0)
    assert.equal(result.externalClose.outcomes[0]?.status, 'skipped')
    assert.match(result.externalClose.outcomes[0]?.reason ?? '', /is review, not done/)
    assert.equal(h.tasks.current[0]?.executionEntries.length, 0)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('closing is idempotent: an issue already recorded as closed is never closed twice', async () => {
  const h = await harness({ tasks: [bug({ externals: [GITEE_42] })] })
  try {
    const first = await h.operations.closeIssues({
      agent: agent(),
      feature: 'demo',
      closeAllCloseable: true,
    })
    assert.equal(first.externalClose.outcomes[0]?.status, 'closed')
    assert.equal(h.requests.length, 1)
    const entriesAfterFirst = h.tasks.current[0]?.executionEntries.length

    const second = await h.operations.closeIssues({
      agent: agent(),
      feature: 'demo',
      closeAllCloseable: true,
    })
    assert.equal(second.authorized, true)
    assert.equal(second.changed, false)
    assert.deepEqual(second.externalClose.outcomes, [])
    assert.equal(h.requests.length, 1, 'the tracker is not called twice')
    assert.equal(h.tasks.current[0]?.executionEntries.length, entriesAfterFirst)

    const selected = await h.operations.closeIssues({
      agent: agent(),
      feature: 'demo',
      issues: [{
        task: 'demo/02',
        platform: 'gitee',
        ownerRepo: 'acme/widgets',
        number: '42',
      }],
    })
    assert.equal(selected.externalClose.outcomes[0]?.status, 'already-closed')
    assert.equal(h.requests.length, 1)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a close failure names the reason and writes it back onto the ticket', async () => {
  const h = await harness({
    tasks: [bug({ externals: [GITEE_42] })],
    respond: () => ({ status: 403, body: '{"message":"Forbidden"}' }),
  })
  try {
    const result = await h.operations.closeIssues({
      agent: agent(),
      feature: 'demo',
      closeAllCloseable: true,
    })
    assert.equal(result.authorized, true)
    assert.equal(result.changed, true)
    assert.equal(h.requests.length, 1)
    const outcome = result.externalClose.outcomes[0]
    assert.equal(outcome?.status, 'failed')
    assert.match(outcome?.reason ?? '', /issue-write permission/i)
    assert.match(outcome?.reason ?? '', /not closed/i)
    assert.equal(outcome?.writtenBack, true)
    const entries = h.tasks.current[0]?.executionEntries ?? []
    assert.equal(entries.length, 1)
    assert.equal(entries[0]?.status, 'failed')
    assert.equal(entries[0]?.reference, 'external-close-failed:gitee:acme/widgets#42')
    assert.match(entries[0]?.summary ?? '', /Could not close external issue gitee:acme\/widgets#42/)
    assert.match(entries[0]?.summary ?? '', /not closed/i)
    const refreshed = await status(h)
    assert.deepEqual(refreshed.closeout.closeableExternalIssues.map(issue => issue.number), ['42'])
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a missing credential fails the close with the named credential and no tracker call', async () => {
  const h = await harness({
    tasks: [bug({ externals: [GITEE_42] })],
    resolveToken: false,
  })
  try {
    const result = await h.operations.closeIssues({
      agent: agent(),
      feature: 'demo',
      closeAllCloseable: true,
    })
    assert.equal(h.requests.length, 0)
    const outcome = result.externalClose.outcomes[0]
    assert.equal(outcome?.status, 'failed')
    assert.match(outcome?.reason ?? '', /GITEE_TOKEN/)
    assert.match(outcome?.reason ?? '', /not closed/i)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})
