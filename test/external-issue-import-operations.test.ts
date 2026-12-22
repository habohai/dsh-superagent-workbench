import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import {
  ExternalIssueImportError,
  createExternalIssueImportOperations,
} from '../src/external-issue-import-operations.js'
import type {
  ExternalIssueImportOperationsDependencies,
} from '../src/external-issue-import-operations.js'
import type { IssueTrackerTransportRequest } from '../src/external-issue-operations.js'
import type { GitRunner } from '../src/git-runner.js'
import { parseWontfixRecord } from '../src/external-issue-import.js'
import { ticketExternalKey } from '../src/task-tickets.js'
import type { TaskBugReportInput, TaskExternalMatch, TaskView } from '../src/task-operations.js'

const ISSUE_URL = 'https://gitee.com/acme/widgets/issues/42'
const EXTERNAL = {
  platform: 'gitee' as const,
  ownerRepo: 'acme/widgets',
  number: '42',
  url: ISSUE_URL,
}
const REASONING = 'src/task-tools.ts:517 drops the save value before the persist call.'
const REFERENCES = ['src/task-tools.ts:517']

function taskView(overrides: Partial<TaskView> = {}): TaskView {
  return {
    id: 'demo/02',
    feature: 'demo',
    number: '02',
    title: 'Save button loses input',
    file: '.scratch/demo/issues/02-save-button.md',
    kind: 'bug',
    regressionOf: '无',
    execution: 'pending',
    worker: 'none',
    reportsSummary: 'none',
    blockedBy: 'None (can start immediately)',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [EXTERNAL],
    eligibility: 'ready',
    ready: true,
    reasons: [],
    errors: [],
    stage: 'idle',
    ...overrides,
  }
}

function issueResponse(overrides: Record<string, unknown> = {}): { status: number; body: string } {
  return {
    status: 200,
    body: JSON.stringify({
      number: 42,
      title: 'Save button loses input',
      body: 'The save button clears the form.',
      state: 'open',
      user: { login: 'alice', name: 'Alice' },
      html_url: ISSUE_URL,
      ...overrides,
    }),
  }
}

function fakeGit(): GitRunner {
  return {
    async run(args) {
      if (args[0] === 'remote' && args[1] === 'get-url') {
        return { stdout: 'git@gitee.com:acme/widgets.git\n', stderr: '' }
      }
      if (args[0] === 'remote') return { stdout: 'origin\n', stderr: '' }
      throw new Error(`unexpected git command ${args.join(' ')}`)
    },
  }
}

function agent(): never {
  return { sessionId: 'test-main' } as never
}

interface HarnessOptions {
  token?: { value: string; source: string } | undefined
  responses?: Array<{ status: number; body: string }>
  tickets?: TaskExternalMatch[]
}

interface Harness {
  root: string
  operations: ReturnType<typeof createExternalIssueImportOperations>
  requests: IssueTrackerTransportRequest[]
  reportInputs: TaskBugReportInput[]
  cleanup(): Promise<void>
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'superagent-import-'))
  await mkdir(join(root, '.scratch', 'demo'), { recursive: true })
  const requests: IssueTrackerTransportRequest[] = []
  const reportInputs: TaskBugReportInput[] = []
  const tickets = [...(options.tickets ?? [])]
  const responses = [...(options.responses ?? [issueResponse()])]
  const tasks: ExternalIssueImportOperationsDependencies['tasks'] = {
    async findExternal(input) {
      const key = ticketExternalKey(input.external)
      return {
        workspace: root,
        matches: tickets.filter(match => ticketExternalKey(match.external) === key),
      }
    },
    async reportBug(input) {
      reportInputs.push(input)
      const external = input.external
      assert.ok(external, 'a confirmed import passes the External reference to reportBug')
      const task = taskView({
        title: input.title,
        phenomenon: input.phenomenon,
        regressionOf: input.regressionOf,
        externals: [external],
      })
      const match: TaskExternalMatch = {
        id: task.id,
        feature: 'demo',
        number: '02',
        title: input.title,
        file: '.scratch/demo/issues/02-save-button.md',
        kind: 'bug',
        execution: 'pending',
        external,
      }
      tickets.push(match)
      return {
        workspace: root,
        feature: 'demo',
        task,
        changed: true,
        file: match.file,
        matches: [],
        experience: [],
        experienceHint: '',
      }
    },
  }
  const dependencies: ExternalIssueImportOperationsDependencies = {
    workspace: {
      async requireBoundMain() {
        return { workspace: { root } } as never
      },
    },
    tasks,
    git: fakeGit(),
    repositories: async () => [{ slot: 'repo', path: root, isWorktree: true }],
    resolveToken: async () => ('token' in options ? options.token : { value: 'secret-token', source: 'test' }),
    transport: async (request) => {
      requests.push(request)
      const next = responses.shift()
      if (next === undefined) throw new Error(`unexpected request ${request.method} ${request.url}`)
      return next
    },
    now: () => new Date('2026-12-17T08:00:00.000Z'),
  }
  return {
    root,
    operations: createExternalIssueImportOperations({ get: () => undefined } as unknown as Context, dependencies),
    requests,
    reportInputs,
    async cleanup() {
      await rm(root, { recursive: true, force: true })
    },
  }
}

async function featureEntries(root: string): Promise<string[]> {
  return (await readdir(join(root, '.scratch', 'demo'))).sort()
}

test('preview fetches only the first post and writes nothing', async () => {
  const h = await harness()
  try {
    const result = await h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL })
    assert.equal(result.status, 'fetched')
    assert.equal(result.platform, 'gitee')
    assert.equal(result.ownerRepo, 'acme/widgets')
    assert.equal(result.number, '42')
    assert.equal(result.title, 'Save button loses input')
    assert.equal(result.body, 'The save button clears the form.')
    assert.deepEqual(result.author, { login: 'alice', name: 'Alice' })
    assert.equal(result.state, 'open')
    assert.equal(result.commentsFetched, false)
    assert.deepEqual(result.comments, [])
    assert.match(result.approvalToken ?? '', /^issue-import:v1:[0-9a-f]{64}$/u)
    assert.equal(h.requests.length, 1)
    assert.equal(h.requests[0].method, 'GET')
    assert.equal(h.requests[0].url, 'https://gitee.com/api/v5/repos/acme/widgets/issues/42')
    assert.equal(h.requests[0].headers.Authorization, 'token secret-token')
    assert.equal(h.requests[0].url.includes('secret-token'), false)
    assert.deepEqual(await featureEntries(h.root), [], 'preview writes no ticket or wontfix record')
  } finally {
    await h.cleanup()
  }
})

test('preview fetches comments only when includeComments is explicitly true', async () => {
  const h = await harness({
    responses: [
      issueResponse(),
      { status: 200, body: JSON.stringify([{ body: 'Me too', user: { login: 'bob' } }]) },
    ],
  })
  try {
    const result = await h.operations.preview({
      agent: agent(),
      feature: 'demo',
      issue: ISSUE_URL,
      includeComments: true,
    })
    assert.equal(result.commentsFetched, true)
    assert.deepEqual(result.comments, [{ author: 'bob', body: 'Me too' }])
    assert.equal(h.requests.length, 2)
    assert.equal(
      h.requests[1].url,
      'https://gitee.com/api/v5/repos/acme/widgets/issues/42/comments?per_page=100',
    )
    assert.equal(h.requests[1].method, 'GET')
    assert.deepEqual(await featureEntries(h.root), [])
  } finally {
    await h.cleanup()
  }
})

test('preview reports an already imported issue without fetching or duplicating it', async () => {
  const existing: TaskExternalMatch = {
    id: 'demo/02',
    feature: 'demo',
    number: '02',
    title: 'Save button loses input',
    file: '.scratch/demo/issues/02-save-button.md',
    kind: 'bug',
    execution: 'pending',
    external: EXTERNAL,
  }
  const h = await harness({ tickets: [existing] })
  try {
    const result = await h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL })
    assert.equal(result.status, 'already-imported')
    assert.deepEqual(result.existingTicket, existing)
    assert.equal(result.approvalToken, undefined)
    assert.equal(h.requests.length, 0, 'an already imported issue is not fetched again')
    assert.deepEqual(await featureEntries(h.root), [])
  } finally {
    await h.cleanup()
  }
})

test('preview names the missing credential and writes or requests nothing', async () => {
  const h = await harness({ token: undefined })
  try {
    await assert.rejects(
      h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL }),
      (error: unknown) => {
        assert.ok(error instanceof ExternalIssueImportError)
        assert.equal(error.code, 'missing-credential')
        assert.match(error.message, /GITEE_TOKEN/)
        assert.match(error.message, /gitee auth login/)
        assert.match(error.message, /No external issue was fetched and nothing was written locally/)
        assert.equal(error.message.includes('secret-token'), false)
        return true
      },
    )
    assert.equal(h.requests.length, 0)
    assert.deepEqual(await featureEntries(h.root), [])
  } finally {
    await h.cleanup()
  }
})

test('an API permission failure names the read permission and writes nothing', async () => {
  const h = await harness({
    responses: [{ status: 403, body: '{"message":"Forbidden"}' }],
  })
  try {
    await assert.rejects(
      h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL }),
      (error: unknown) => {
        assert.ok(error instanceof ExternalIssueImportError)
        assert.equal(error.code, 'api-failure')
        assert.match(error.message, /issue-read permission/i)
        assert.match(error.message, /GITEE_TOKEN/)
        assert.match(error.message, /Nothing was fetched and nothing was written locally/)
        return true
      },
    )
    assert.equal(h.requests.length, 1)
    assert.deepEqual(await featureEntries(h.root), [])
  } finally {
    await h.cleanup()
  }
})

test('apply writes nothing before explicit human confirmation', async () => {
  const h = await harness()
  try {
    const previewed = await h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL })
    await assert.rejects(
      h.operations.apply({
        agent: agent(),
        feature: 'demo',
        issue: ISSUE_URL,
        verdict: 'yes',
        reasoning: REASONING,
        references: REFERENCES,
        approvalToken: previewed.approvalToken,
      }),
      (error: unknown) => error instanceof ExternalIssueImportError
        && error.code === 'confirmation-required'
        && /Nothing was written/u.test(error.message),
    )
    assert.equal(h.requests.length, 1, 'an unconfirmed apply does not re-fetch the issue')
    assert.equal(h.reportInputs.length, 0)
    assert.deepEqual(await featureEntries(h.root), [])

    await assert.rejects(
      h.operations.apply({
        agent: agent(),
        feature: 'demo',
        issue: ISSUE_URL,
        verdict: 'no',
        reasoning: REASONING,
        references: REFERENCES,
        confirmed: true,
      }),
      (error: unknown) => error instanceof ExternalIssueImportError
        && error.code === 'stale-preview'
        && /approval token is required/i.test(error.message),
    )
    assert.equal(h.requests.length, 1)
    assert.deepEqual(await featureEntries(h.root), [])
  } finally {
    await h.cleanup()
  }
})

test('apply refuses a stale preview token before writing', async () => {
  const h = await harness({
    responses: [
      issueResponse(),
      issueResponse({ body: 'The changed body was edited after the preview.' }),
    ],
  })
  try {
    const previewed = await h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL })
    await assert.rejects(
      h.operations.apply({
        agent: agent(),
        feature: 'demo',
        issue: ISSUE_URL,
        verdict: 'yes',
        reasoning: REASONING,
        references: REFERENCES,
        approvalToken: previewed.approvalToken,
        confirmed: true,
      }),
      (error: unknown) => error instanceof ExternalIssueImportError
        && error.code === 'stale-preview'
        && /changed since the preview/u.test(error.message),
    )
    assert.equal(h.reportInputs.length, 0)
    assert.deepEqual(await featureEntries(h.root), [])
  } finally {
    await h.cleanup()
  }
})

test('a confirmed yes creates the bug ticket with External and the verdict, and never mutates the issue', async () => {
  const h = await harness({ responses: [issueResponse(), issueResponse()] })
  try {
    const previewed = await h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL })
    const result = await h.operations.apply({
      agent: agent(),
      feature: 'demo',
      issue: ISSUE_URL,
      verdict: 'yes',
      reasoning: REASONING,
      references: REFERENCES,
      approvalToken: previewed.approvalToken,
      confirmed: true,
    })
    assert.equal(result.outcome, 'created')
    assert.equal(result.task?.id, 'demo/02')
    assert.equal(result.file, '.scratch/demo/issues/02-save-button.md')
    assert.deepEqual(result.external, EXTERNAL)
    assert.equal(h.reportInputs.length, 1)
    const reported = h.reportInputs[0]!
    assert.equal(reported.title, 'Save button loses input')
    assert.match(reported.phenomenon ?? '', /clears the form/)
    assert.match(reported.reproduction ?? '', /external issue https:\/\/gitee\.com\/acme\/widgets\/issues\/42/)
    assert.equal(reported.regressionOf, '无')
    assert.match(reported.discoverySource ?? '', /gitee:acme\/widgets#42/)
    assert.deepEqual(reported.external, EXTERNAL)
    assert.deepEqual(reported.verdict, {
      verdict: 'yes',
      reasoning: REASONING,
      references: REFERENCES,
    })
    for (const request of h.requests) {
      assert.equal(request.method, 'GET', 'the import never mutates the external issue')
    }
  } finally {
    await h.cleanup()
  }
})

test('a no verdict records one traceable wontfix decision and is idempotent', async () => {
  const h = await harness({ responses: [issueResponse(), issueResponse()] })
  try {
    const previewed = await h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL })
    const first = await h.operations.apply({
      agent: agent(),
      feature: 'demo',
      issue: ISSUE_URL,
      verdict: 'no',
      reasoning: REASONING,
      references: REFERENCES,
      approvalToken: previewed.approvalToken,
      confirmed: true,
    })
    assert.equal(first.outcome, 'wontfix')
    assert.equal(first.file, '.scratch/demo/wontfix/gitee-acme-widgets-42.md')
    assert.deepEqual(await featureEntries(h.root), ['wontfix'])
    assert.equal(h.reportInputs.length, 0, 'a no verdict never creates a bug ticket')
    const content = await readFile(join(h.root, first.file!), 'utf8')
    assert.match(content, /^\*\*External:\*\* gitee:acme\/widgets#42 https:\/\/gitee\.com\/acme\/widgets\/issues\/42$/m)
    assert.match(content, /^\*\*Status:\*\* wontfix$/m)
    assert.match(content, /^\*\*Reasoning:\*\* src\/task-tools\.ts:517/mu)
    assert.match(content, /^- src\/task-tools\.ts:517$/m)
    assert.equal(content.includes('**Kind:** bug'), false)
    const parsed = parseWontfixRecord(content)
    assert.equal(parsed?.external.number, '42')

    const second = await h.operations.apply({
      agent: agent(),
      feature: 'demo',
      issue: ISSUE_URL,
      verdict: 'no',
      reasoning: REASONING,
      references: REFERENCES,
      approvalToken: previewed.approvalToken,
      confirmed: true,
    })
    assert.equal(second.outcome, 'already-wontfix')
    assert.equal(h.requests.length, 2, 'the second no is a no-op without another fetch')
    assert.deepEqual(await featureEntries(h.root), ['wontfix'])
  } finally {
    await h.cleanup()
  }
})

test('a confirmed yes refuses to override an existing wontfix decision', async () => {
  const h = await harness({ responses: [issueResponse(), issueResponse()] })
  try {
    const previewed = await h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL })
    await h.operations.apply({
      agent: agent(),
      feature: 'demo',
      issue: ISSUE_URL,
      verdict: 'no',
      reasoning: REASONING,
      references: REFERENCES,
      approvalToken: previewed.approvalToken,
      confirmed: true,
    })
    await assert.rejects(
      h.operations.apply({
        agent: agent(),
        feature: 'demo',
        issue: ISSUE_URL,
        verdict: 'yes',
        reasoning: REASONING,
        references: REFERENCES,
        approvalToken: previewed.approvalToken,
        confirmed: true,
      }),
      (error: unknown) => error instanceof ExternalIssueImportError
        && error.code === 'wontfix-conflict'
        && /nothing was written/u.test(error.message),
    )
    assert.equal(h.reportInputs.length, 0)
    assert.deepEqual(await featureEntries(h.root), ['wontfix'])
  } finally {
    await h.cleanup()
  }
})

test('the same platform + owner/repo + number never produces a second ticket', async () => {
  const h = await harness({ responses: [issueResponse(), issueResponse()] })
  try {
    const previewed = await h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL })
    const first = await h.operations.apply({
      agent: agent(),
      feature: 'demo',
      issue: ISSUE_URL,
      verdict: 'yes',
      reasoning: REASONING,
      references: REFERENCES,
      approvalToken: previewed.approvalToken,
      confirmed: true,
    })
    assert.equal(first.outcome, 'created')
    const second = await h.operations.apply({
      agent: agent(),
      feature: 'demo',
      issue: ISSUE_URL,
      verdict: 'yes',
      reasoning: REASONING,
      references: REFERENCES,
      approvalToken: previewed.approvalToken,
      confirmed: true,
    })
    assert.equal(second.outcome, 'already-imported')
    assert.equal(second.existingTicket?.id, 'demo/02')
    assert.equal(h.reportInputs.length, 1, 'no duplicate ticket is created')
    assert.equal(h.requests.length, 2, 'the second apply does not fetch the source again')
  } finally {
    await h.cleanup()
  }
})

test('needs-more-info writes nothing and needs no confirmation', async () => {
  const h = await harness()
  try {
    await h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL })
    const result = await h.operations.apply({
      agent: agent(),
      feature: 'demo',
      issue: ISSUE_URL,
      verdict: 'needs-more-info',
      reasoning: 'The report needs the browser version before src/form.ts:12 can be checked.',
      references: ['src/form.ts:12'],
    })
    assert.equal(result.outcome, 'needs-more-info')
    assert.equal(h.requests.length, 1, 'no extra fetch for a no-write verdict')
    assert.equal(h.reportInputs.length, 0)
    assert.deepEqual(await featureEntries(h.root), [])
  } finally {
    await h.cleanup()
  }
})

test('rejects malformed references and restated verdicts before writing', async () => {
  const h = await harness({ responses: [issueResponse(), issueResponse()] })
  try {
    await assert.rejects(
      h.operations.preview({
        agent: agent(),
        feature: 'demo',
        issue: 'https://gitee.com/acme/widgets/pulls/1',
      }),
      (error: unknown) => error instanceof ExternalIssueImportError
        && error.code === 'invalid-reference'
        && /pull\/merge request/i.test(error.message),
    )
    assert.equal(h.requests.length, 0)

    const previewed = await h.operations.preview({ agent: agent(), feature: 'demo', issue: ISSUE_URL })
    await assert.rejects(
      h.operations.apply({
        agent: agent(),
        feature: 'demo',
        issue: ISSUE_URL,
        verdict: 'yes',
        reasoning: 'The save button clears the form.',
        references: REFERENCES,
        approvalToken: previewed.approvalToken,
        confirmed: true,
      }),
      (error: unknown) => error instanceof ExternalIssueImportError
        && error.code === 'invalid-verdict'
        && /only restates/i.test(error.message),
    )
    assert.equal(h.reportInputs.length, 0)
    assert.deepEqual(await featureEntries(h.root), [])
  } finally {
    await h.cleanup()
  }
})

test('a short reference resolves the platform from the repository remote', async () => {
  const h = await harness({ responses: [issueResponse()] })
  try {
    const result = await h.operations.preview({
      agent: agent(),
      feature: 'demo',
      issue: 'acme/widgets#42',
    })
    assert.equal(result.status, 'fetched')
    assert.equal(result.platform, 'gitee')
    assert.equal(result.external.number, '42')
    assert.equal(h.requests[0].url, 'https://gitee.com/api/v5/repos/acme/widgets/issues/42')
  } finally {
    await h.cleanup()
  }
})
