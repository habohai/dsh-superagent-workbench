import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import {
  ExternalIssueError,
  createExternalIssueOperations,
  createFetchTransport,
} from '../src/external-issue-operations.js'
import type {
  ExternalIssueOperationsDependencies,
  IssueTrackerTransportRequest,
} from '../src/external-issue-operations.js'
import type { GitRunner } from '../src/git-runner.js'
import type { TaskOperations, TaskView } from '../src/task-operations.js'
import {
  parseTicketContent,
  renderBugTicket,
  upsertExternalReference,
} from '../src/task-tickets.js'
import type { TicketExternalReference } from '../src/task-tickets.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'

const GITEE_ISSUE: TicketExternalReference = {
  platform: 'gitee',
  ownerRepo: 'acme/widgets',
  number: '42',
  url: 'https://gitee.com/acme/widgets/issues/42',
}

function bugTask(overrides: Partial<TaskView> = {}): TaskView {
  return {
    id: 'demo/02',
    feature: 'demo',
    number: '02',
    title: 'Save button loses input',
    file: '.scratch/demo/issues/02-save-button.md',
    triageStatus: 'ready-for-agent',
    kind: 'bug',
    regressionOf: 'demo/01',
    phenomenon: 'The save button clears the form.',
    reproduction: '1) open the form 2) type a value 3) press Save',
    expected: 'The value is saved.',
    actual: 'The form clears.',
    originatingTask: 'demo/01',
    execution: 'pending',
    worker: 'none',
    reportsSummary: 'none',
    blockedBy: 'None (can start immediately)',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'ready',
    ready: true,
    reasons: [],
    errors: [],
    stage: 'idle',
    ...overrides,
  }
}

function externalKey(reference: TicketExternalReference): string {
  return `${reference.platform}\u0000${reference.ownerRepo}\u0000${reference.number}`
}

interface FakeTasks {
  operations: Pick<TaskOperations, 'read' | 'appendExternal'>
  appended: TicketExternalReference[]
  current(): TaskView
}

function fakeTasks(initial: TaskView): FakeTasks {
  let current = initial
  const appended: TicketExternalReference[] = []
  const operations: Pick<TaskOperations, 'read' | 'appendExternal'> = {
    async read() {
      return { workspace: '/workspace', feature: 'demo', task: current }
    },
    async appendExternal(input) {
      appended.push(input.external)
      const existing = current.externals.find(entry => externalKey(entry) === externalKey(input.external))
      const externals = existing === undefined
        ? [...current.externals, input.external]
        : current.externals.map(entry => (
          externalKey(entry) === externalKey(input.external) ? input.external : entry
        ))
      const changed = existing === undefined
        || existing.url !== input.external.url
      current = { ...current, externals }
      return {
        workspace: '/workspace',
        feature: 'demo',
        task: current,
        changed,
        external: input.external,
      }
    },
  }
  return { operations, appended, current: () => current }
}

function fakeWorkspace(root = '/workspace'): Pick<WorkspaceOperations, 'requireBoundMain'> {
  return {
    async requireBoundMain() {
      return { workspace: { root } } as never
    },
  }
}

function fakeGit(remote = 'git@gitee.com:acme/widgets.git'): GitRunner {
  return {
    async run(args) {
      if (args[0] === 'remote' && args[1] === 'get-url') return { stdout: `${remote}\n`, stderr: '' }
      if (args[0] === 'remote') return { stdout: 'origin\n', stderr: '' }
      throw new Error(`unexpected git command ${args.join(' ')}`)
    },
  }
}

interface Harness {
  operations: ReturnType<typeof createExternalIssueOperations>
  tasks: FakeTasks
  requests: IssueTrackerTransportRequest[]
  appended: TicketExternalReference[]
}

function harness(options: {
  task?: TaskView
  remote?: string
  repositories?: Array<{ slot: string; path: string; isWorktree: boolean }>
  token?: { value: string; source: string } | undefined
  respond?: (request: IssueTrackerTransportRequest) => { status: number; body: string }
  appendError?: Error
} = {}): Harness {
  const tasks = fakeTasks(options.task ?? bugTask())
  const requests: IssueTrackerTransportRequest[] = []
  const dependencies: ExternalIssueOperationsDependencies = {
    workspace: fakeWorkspace(),
    tasks: options.appendError === undefined
      ? tasks.operations
      : {
        ...tasks.operations,
        async appendExternal() {
          throw options.appendError
        },
      },
    git: fakeGit(options.remote ?? 'git@gitee.com:acme/widgets.git'),
    repositories: async () => options.repositories ?? [{ slot: 'repo', path: '/repo', isWorktree: true }],
    resolveToken: async () => ('token' in options ? options.token : { value: 'secret-token', source: 'test' }),
    transport: async (request) => {
      requests.push(request)
      return options.respond === undefined
        ? {
          status: 201,
          body: JSON.stringify({
            number: 42,
            html_url: 'https://gitee.com/acme/widgets/issues/42',
          }),
        }
        : options.respond(request)
    },
  }
  return {
    operations: createExternalIssueOperations({ get: () => undefined } as unknown as Context, dependencies),
    tasks,
    requests,
    appended: tasks.appended,
  }
}

function agent(): never {
  return { sessionId: 'test-main' } as never
}

test('creates one external issue and writes External back into the ticket', async () => {
  const h = harness()
  const result = await h.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' })
  assert.equal(result.created, true)
  assert.equal(result.updated, false)
  assert.equal(result.platform, 'gitee')
  assert.equal(result.ownerRepo, 'acme/widgets')
  assert.deepEqual(result.external, GITEE_ISSUE)
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0].method, 'POST')
  assert.equal(h.requests[0].url, 'https://gitee.com/api/v5/repos/acme/widgets/issues')
  assert.equal(h.requests[0].headers.Authorization, 'token secret-token')
  const body = JSON.parse(h.requests[0].body ?? '')
  assert.equal(body.title, 'Save button loses input')
  assert.match(body.body, /\*\*Phenomenon:\*\* The save button clears the form\./)
  assert.match(body.body, /\*\*Reproduction:\*\* 1\) open the form/)
  assert.match(body.body, /\*\*Originating Task:\*\* demo\/01/)
  assert.equal(body.body.includes('## Executions'), false)
  assert.deepEqual(h.appended, [GITEE_ISSUE])
  assert.equal(h.tasks.current().externals.length, 1)
})

test('redacts the active token from the issue title and body', async () => {
  const h = harness({
    task: bugTask({
      title: 'Leak secret-token in the title',
      phenomenon: 'The command printed secret-token to the log.',
    }),
  })
  await h.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' })
  const payload = JSON.parse(h.requests[0].body ?? '')
  assert.equal(payload.title.includes('secret-token'), false)
  assert.equal(payload.body.includes('secret-token'), false)
  assert.match(payload.body, /\[redacted\]/)
})

test('successfully writes External into a real ticket file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'superagent-push-'))
  const ticketPath = join(directory, '02-save-button.md')
  try {
    await writeFile(ticketPath, renderBugTicket({
      number: '02',
      title: 'Save button loses input',
      phenomenon: 'The save button clears the form.',
      reproduction: '1) open the form 2) type a value 3) press Save',
      expected: 'The value is saved.',
      actual: 'The form clears.',
      regressionOf: 'demo/01',
      originatingTask: 'demo/01',
    }), 'utf8')
    const operations = createExternalIssueOperations({ get: () => undefined } as unknown as Context, {
      workspace: fakeWorkspace(directory),
      tasks: {
        async read() {
          const parsed = parseTicketContent(await readFile(ticketPath, 'utf8'), '02-save-button.md')
          return {
            workspace: directory,
            feature: 'demo',
            task: bugTask({
              phenomenon: parsed.phenomenon,
              reproduction: parsed.reproduction,
              expected: parsed.expected,
              actual: parsed.actual,
              originatingTask: parsed.originatingTask,
              externals: parsed.externals,
            }),
          }
        },
        async appendExternal(input) {
          const updated = upsertExternalReference(
            await readFile(ticketPath, 'utf8'),
            input.external,
          )
          if (updated.changed) await writeFile(ticketPath, updated.content, 'utf8')
          const parsed = parseTicketContent(updated.content, '02-save-button.md')
          return {
            workspace: directory,
            feature: 'demo',
            task: bugTask({ externals: parsed.externals }),
            changed: updated.changed,
            external: input.external,
          }
        },
      },
      git: fakeGit(),
      repositories: async () => [{ slot: 'repo', path: directory, isWorktree: true }],
      resolveToken: async () => ({ value: 'secret-token', source: 'test' }),
      transport: async () => ({
        status: 201,
        body: JSON.stringify({
          number: 42,
          html_url: 'https://gitee.com/acme/widgets/issues/42',
        }),
      }),
    })
    const result = await operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' })
    assert.equal(result.created, true)
    const ticket = await readFile(ticketPath, 'utf8')
    assert.match(ticket, /^\*\*External:\*\* gitee:acme\/widgets#42 https:\/\/gitee\.com\/acme\/widgets\/issues\/42$/m)
    assert.match(ticket, /^\*\*Kind:\*\* bug$/m)
    assert.equal(parseTicketContent(ticket).externals.length, 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('pushing again updates the recorded issue instead of creating a duplicate', async () => {
  const h = harness({ task: bugTask({ externals: [GITEE_ISSUE] }) })
  const first = await h.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' })
  assert.equal(first.created, false)
  assert.equal(first.updated, true)
  assert.equal(h.requests[0].method, 'PATCH')
  assert.equal(h.requests[0].url, 'https://gitee.com/api/v5/repos/acme/widgets/issues/42')
  assert.equal(h.tasks.current().externals.length, 1)

  const second = await h.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' })
  assert.equal(second.created, false)
  assert.equal(h.requests.length, 2)
  assert.equal(h.requests[1].method, 'PATCH')
  assert.equal(h.tasks.current().externals.length, 1)
  assert.equal(h.appended.length, 2)
})

test('keeps External entries for other repositories while adding this one', async () => {
  const github: TicketExternalReference = {
    platform: 'github',
    ownerRepo: 'acme/widgets',
    number: '9',
    url: 'https://github.com/acme/widgets/issues/9',
  }
  const h = harness({ task: bugTask({ externals: [github] }) })
  const result = await h.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' })
  assert.equal(result.created, true)
  assert.equal(result.external.platform, 'gitee')
  assert.deepEqual(h.tasks.current().externals, [github, GITEE_ISSUE])
})

test('refuses to guess between multiple recorded issues for the same repository', async () => {
  const h = harness({
    task: bugTask({
      externals: [
        GITEE_ISSUE,
        { ...GITEE_ISSUE, number: '43', url: 'https://gitee.com/acme/widgets/issues/43' },
      ],
    }),
  })
  await assert.rejects(
    h.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' }),
    (error: unknown) => error instanceof ExternalIssueError && error.code === 'invalid-external',
  )
  assert.equal(h.requests.length, 0)
})

test('fails with the named missing credential and performs no request or write', async () => {
  const h = harness({ token: undefined })
  await assert.rejects(
    h.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' }),
    (error: unknown) => {
      assert.ok(error instanceof ExternalIssueError)
      assert.equal(error.code, 'missing-credential')
      assert.match(error.message, /GITEE_TOKEN/)
      assert.match(error.message, /gitee auth login/)
      assert.match(error.message, /No external issue was created/)
      assert.equal(error.message.includes('secret-token'), false)
      return true
    },
  )
  assert.equal(h.requests.length, 0)
  assert.equal(h.appended.length, 0)
})

test('an API permission failure names the permission and does not report success', async () => {
  const h = harness({
    respond: () => ({ status: 403, body: '{"message":"Forbidden"}' }),
  })
  await assert.rejects(
    h.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' }),
    (error: unknown) => {
      assert.ok(error instanceof ExternalIssueError)
      assert.equal(error.code, 'api-failure')
      assert.match(error.message, /issue-write permission/i)
      assert.match(error.message, /GITEE_TOKEN/)
      return true
    },
  )
  assert.equal(h.appended.length, 0)
})

test('a transport failure is reported as an API failure with no write-back', async () => {
  const tasks = fakeTasks(bugTask())
  const operations = createExternalIssueOperations({ get: () => undefined } as unknown as Context, {
    workspace: fakeWorkspace(),
    tasks: tasks.operations,
    git: fakeGit(),
    repositories: async () => [{ slot: 'repo', path: '/repo', isWorktree: true }],
    resolveToken: async () => ({ value: 'secret-token', source: 'test' }),
    transport: async () => {
      throw new Error('socket closed')
    },
  })
  await assert.rejects(
    operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' }),
    (error: unknown) => {
      assert.ok(error instanceof ExternalIssueError)
      assert.equal(error.code, 'api-failure')
      assert.match(error.message, /No external issue was created or changed/)
      return true
    },
  )
  assert.equal(tasks.appended.length, 0)
})

test('a ticket write-back failure names the existing external issue instead of claiming success', async () => {
  const h = harness({ appendError: new Error('ticket is read-only') })
  await assert.rejects(
    h.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' }),
    (error: unknown) => {
      assert.ok(error instanceof ExternalIssueError)
      assert.equal(error.code, 'write-back-failed')
      assert.match(error.message, /issue exists/)
      assert.match(error.message, /\*\*External:\*\* gitee:acme\/widgets#42/)
      return true
    },
  )
})

test('refuses non-bug tickets and unsupported remotes before any request', async () => {
  const notBug = harness({ task: bugTask({ kind: undefined }) })
  await assert.rejects(
    notBug.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' }),
    (error: unknown) => error instanceof ExternalIssueError && error.code === 'not-bug-ticket',
  )

  const unsupported = harness({ remote: 'git@bitbucket.org:acme/widgets.git' })
  await assert.rejects(
    unsupported.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' }),
    (error: unknown) => error instanceof ExternalIssueError
      && error.code === 'remote-unsupported'
      && /not a recognized .* remote/u.test(error.message),
  )
  assert.equal(unsupported.requests.length, 0)
})

test('requires a repo slot when the Workspace has several repositories', async () => {
  const h = harness({
    repositories: [
      { slot: 'frontend', path: '/frontend', isWorktree: true },
      { slot: 'backend', path: '/backend', isWorktree: true },
    ],
  })
  await assert.rejects(
    h.operations.push({ agent: agent(), feature: 'demo', task: 'demo/02' }),
    (error: unknown) => error instanceof ExternalIssueError
      && error.code === 'repo-required'
      && /frontend, backend/u.test(error.message),
  )
  const selected = await h.operations.push({
    agent: agent(),
    feature: 'demo',
    task: 'demo/02',
    repo: 'backend',
  })
  assert.equal(selected.created, true)
})

test('the default fetch transport sends the request to a local HTTP stub', async () => {
  const received: Array<{ method?: string; header?: string; body: string }> = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.on('end', () => {
      received.push({
        ...(request.method === undefined ? {} : { method: request.method }),
        ...(request.headers.authorization === undefined ? {} : { header: request.headers.authorization }),
        body,
      })
      response.writeHead(201, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ number: 5, html_url: 'http://127.0.0.1/5' }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    const transport = createFetchTransport(5_000)
    const response = await transport({
      method: 'POST',
      url: `http://127.0.0.1:${address.port}/repos/acme/widgets/issues`,
      headers: { Authorization: 'token local-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'T', body: 'B' }),
    })
    assert.equal(response.status, 201)
    assert.equal(response.body.includes('"number":5'), true)
    assert.equal(received.length, 1)
    assert.equal(received[0].method, 'POST')
    assert.equal(received[0].header, 'token local-token')
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(error => (error === undefined ? resolve() : reject(error)))
    })
  }
})
