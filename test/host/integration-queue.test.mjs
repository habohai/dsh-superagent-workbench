import assert from 'node:assert/strict'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import { deferred, waitFor } from './helpers/workspace-run-script.mjs'

let host
let queueModule

before(async () => {
  host = await openRealHost()
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await host.ctx.plugin(pluginModule, pluginModule.Config({}))
  queueModule = await import(pathToFileURL(join(host.workspace, 'lib', 'integration-queue.js')).href)
})

after(async () => {
  await host?.close()
})

function uniqueWorkspace(label) {
  return join(host.home, `queue-${label}-${randomUUID()}`)
}

async function waitForRequest(queue, id, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const request = await queue.get(id)
    if (request !== undefined && queueModule.isIntegrationQueueTerminal(request.status)) return request
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for integration queue request ${id}`)
}

function passThroughRunner(seen = []) {
  return async (request) => {
    seen.push(request.task)
    return {
      status: 'done',
      result: {
        outcome: 'passed',
        message: `finished ${request.task}`,
        payload: { task: request.task, kind: request.kind },
      },
    }
  }
}

test('the per-Workspace queue runs one request at a time in FIFO order and persists every field', async () => {
  const workspace = uniqueWorkspace('serial')
  const first = deferred()
  const second = deferred()
  const seen = []
  let active = 0
  let maxActive = 0
  const queue = new queueModule.IntegrationQueue({
    runner: async (request) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      seen.push(request.task)
      try {
        await (seen.length === 1 ? first.promise : second.promise)
      } finally {
        active -= 1
      }
      return {
        status: 'done',
        result: {
          outcome: 'passed',
          message: `finished ${request.task}`,
          execution: 'done',
          payload: { task: request.task },
        },
      }
    },
  })
  await queue.start()

  const submittedOne = await queue.submit({
    kind: 'integrate',
    workspace,
    feature: 'demo',
    task: 'demo/01',
    submitter: 'session-1',
  })
  const submittedTwo = await queue.submit({
    kind: 'integrate',
    workspace,
    feature: 'demo',
    task: 'demo/02',
    submitter: 'session-2',
  })
  assert.equal(submittedOne.created, true)
  assert.equal(submittedTwo.created, true)
  assert.notEqual(submittedOne.request.id, submittedTwo.request.id)

  await waitFor(() => seen.length === 1, 'the first request to start')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(seen, ['demo/01'], 'the second request never overlaps the first')
  assert.equal(active, 1)
  assert.equal(maxActive, 1)

  first.resolve()
  await waitFor(() => seen.length === 2, 'the second request to start after the first finished')
  second.resolve()

  const doneOne = await waitForRequest(queue, submittedOne.request.id)
  const doneTwo = await waitForRequest(queue, submittedTwo.request.id)
  assert.deepEqual(seen, ['demo/01', 'demo/02'])
  assert.equal(maxActive, 1, 'the consumer never processed two requests at once')
  assert.equal(doneOne.status, 'done')
  assert.equal(doneTwo.status, 'done')

  const state = JSON.parse(await readFile(queueModule.integrationQueueStatePath(), 'utf8'))
  const requests = state.workspaces[workspace].requests
  assert.equal(requests.length, 2, 'the two requests are the Workspace partition FIFO list')
  const [one, two] = requests
  for (const request of requests) {
    assert.equal(typeof request.id, 'string')
    assert.equal(request.workspace, workspace)
    assert.equal(request.feature, 'demo')
    assert.equal(typeof request.task, 'string')
    assert.equal(typeof request.submitter, 'string')
    assert.equal(request.status, 'done')
    assert.equal(request.attempts, 1)
    assert.equal(request.result.outcome, 'passed')
    assert.equal(typeof request.result.message, 'string')
    assert.equal(typeof request.createdAt, 'string')
    assert.equal(typeof request.updatedAt, 'string')
    assert.equal(typeof request.startedAt, 'string')
    assert.equal(typeof request.finishedAt, 'string')
  }
  assert.equal(one.submitter, 'session-1')
  assert.equal(two.submitter, 'session-2')
  assert.ok(one.finishedAt <= two.startedAt,
    'the second request only starts after the first request reached a terminal state')

  const reread = await new queueModule.IntegrationQueueStore().read()
  assert.equal(reread.workspaces[workspace].requests.length, 2,
    'a fresh store instance reads the persisted queue back')
})

test('verify has its own serial lane and never queues worktree/integrate behind a verification', async () => {
  const workspace = uniqueWorkspace('lanes')
  const gates = new Map()
  const openGate = (key) => {
    const gate = deferred()
    gates.set(key, gate.promise)
    return gate
  }
  const integrateOne = openGate('integrate:demo/01')
  const verifyOne = openGate('verify:demo/01')
  const integrateTwo = openGate('integrate:demo/02')
  const verifyTwo = openGate('verify:demo/02')
  const seen = []
  const active = { integration: 0, verify: 0 }
  const maxActive = { integration: 0, verify: 0 }
  const queue = new queueModule.IntegrationQueue({
    runner: async (request) => {
      const lane = queueModule.integrationQueueLane(request.kind)
      const key = `${request.kind}:${request.task}`
      seen.push(key)
      active[lane] += 1
      maxActive[lane] = Math.max(maxActive[lane], active[lane])
      try {
        const gate = gates.get(key)
        if (gate !== undefined) await gate
      } finally {
        active[lane] -= 1
      }
      return {
        status: 'done',
        result: {
          outcome: 'passed',
          message: `finished ${key}`,
          payload: { kind: request.kind, task: request.task },
        },
      }
    },
  })
  await queue.start()

  const submit = (kind, task) => queue.submit({ kind, workspace, feature: 'demo', task, submitter: 'session-lanes' })

  const oneIntegrate = await submit('integrate', 'demo/01')
  await waitFor(() => seen.includes('integrate:demo/01'), 'the first integration to start')
  const oneVerify = await submit('verify', 'demo/01')
  await waitFor(() => seen.includes('verify:demo/01'), 'the verification to start beside the integration')
  const runningIntegrate = await queue.get(oneIntegrate.request.id)
  const runningVerify = await queue.get(oneVerify.request.id)
  assert.equal(runningIntegrate.status, 'running')
  assert.equal(runningVerify.status, 'running',
    'the verify lane and the integration lane both move at the same time in one Workspace')

  // Requests of both kinds are submitted while both lanes are busy: each lane
  // still takes one request at a time, in FIFO order.
  const twoIntegrate = await submit('integrate', 'demo/02')
  const twoVerify = await submit('verify', 'demo/02')
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal((await queue.get(twoIntegrate.request.id)).status, 'queued',
    'worktree/integrate requests stay serial in their lane')
  assert.equal((await queue.get(twoVerify.request.id)).status, 'queued',
    'verification requests stay serial in their lane')

  integrateOne.resolve()
  await waitFor(() => seen.includes('integrate:demo/02'), 'the second integration to start after the first finished')
  assert.equal((await queue.get(oneVerify.request.id)).status, 'running',
    'the running verification does not block the next integrate request')
  assert.equal((await queue.get(twoVerify.request.id)).status, 'queued',
    'the second verification still waits for the first verification only')

  verifyOne.resolve()
  await waitFor(() => seen.includes('verify:demo/02'), 'the second verification to start after the first finished')
  assert.equal((await queue.get(twoVerify.request.id)).status, 'running')
  integrateTwo.resolve()
  verifyTwo.resolve()

  for (const submitted of [oneIntegrate, oneVerify, twoIntegrate, twoVerify]) {
    const done = await waitForRequest(queue, submitted.request.id)
    assert.equal(done.status, 'done')
  }
  assert.equal(maxActive.integration, 1, 'the worktree/integrate lane never runs two requests at once')
  assert.equal(maxActive.verify, 1, 'the verify lane never runs two verifications at once')

  const persisted = (await new queueModule.IntegrationQueueStore().read()).workspaces[workspace].requests
  assert.deepEqual(persisted.map(request => queueModule.integrationQueueLane(request.kind)).sort(),
    ['integration', 'integration', 'verify', 'verify'],
    'the persisted records name both lanes of the split queue')
  const persistedIntegrations = persisted.filter(request => (
    queueModule.integrationQueueLane(request.kind) === 'integration'
  ))
  assert.ok(persistedIntegrations[0].finishedAt <= persistedIntegrations[1].startedAt,
    'the integration lane keeps FIFO serialization across worktree/integrate requests')
  const persistedVerifications = persisted.filter(request => request.kind === 'verify')
  assert.ok(persistedVerifications[0].finishedAt <= persistedVerifications[1].startedAt,
    'the verify lane keeps FIFO serialization for verification requests')
})

test('a duplicate verification submission joins the running request and runs it once', async () => {
  const workspace = uniqueWorkspace('verify-idempotent')
  const gate = deferred()
  let runs = 0
  const queue = new queueModule.IntegrationQueue({
    runner: async (request) => {
      runs += 1
      await gate.promise
      return {
        status: 'done',
        result: { outcome: 'passed', message: `finished ${request.task}`, payload: { task: request.task } },
      }
    },
  })
  await queue.start()

  const first = await queue.submit({
    kind: 'verify',
    workspace,
    feature: 'demo',
    task: 'demo/01',
    submitter: 'session-verify-idem',
  })
  const duplicate = await queue.submit({
    kind: 'verify',
    workspace,
    feature: 'demo',
    task: 'demo/01',
    submitter: 'session-verify-idem',
  })
  assert.equal(duplicate.created, false)
  assert.equal(duplicate.request.id, first.request.id, 'the duplicate joined the same verify request')

  gate.resolve()
  const done = await waitForRequest(queue, first.request.id)
  assert.equal(done.status, 'done')
  assert.equal(runs, 1, 'verification never ran twice for one request')
})

test('concurrent submissions are serialized into one durable queue file without lost updates', async () => {
  const workspace = uniqueWorkspace('writes')
  const queue = new queueModule.IntegrationQueue({ runner: passThroughRunner() })
  await queue.start()

  await Promise.all(Array.from({ length: 12 }, (_, index) => queue.submit({
    kind: 'integrate',
    workspace,
    feature: 'demo',
    task: `demo/${String(index + 1).padStart(2, '0')}`,
    submitter: 'session-writer',
  })))

  const deadline = Date.now() + 8000
  let requests = []
  while (Date.now() < deadline) {
    requests = await queue.list(workspace)
    if (requests.length === 12 && requests.every(request => request.status === 'done')) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(requests.length, 12, 'no concurrent submission dropped another update')
  assert.equal(requests.every(request => request.status === 'done'), true)
  assert.deepEqual(requests.map(request => request.task), Array.from(
    { length: 12 },
    (_, index) => `demo/${String(index + 1).padStart(2, '0')}`,
  ), 'requests stay in submission order')
})

test('a failed request is recorded with a readable reason and never blocks later requests', async () => {
  const workspace = uniqueWorkspace('failure')
  const seen = []
  const queue = new queueModule.IntegrationQueue({
    runner: async (request) => {
      seen.push(request.task)
      if (request.task === 'demo/01') {
        throw new Error('the first request exploded')
      }
      return {
        status: 'done',
        result: { outcome: 'passed', message: `finished ${request.task}`, payload: { task: request.task } },
      }
    },
  })
  await queue.start()

  const bad = await queue.submit({
    kind: 'integrate',
    workspace,
    feature: 'demo',
    task: 'demo/01',
    submitter: 'session-failure',
  })
  const good = await queue.submit({
    kind: 'integrate',
    workspace,
    feature: 'demo',
    task: 'demo/02',
    submitter: 'session-failure',
  })

  const badResult = await waitForRequest(queue, bad.request.id)
  const goodResult = await waitForRequest(queue, good.request.id)
  assert.deepEqual(seen, ['demo/01', 'demo/02'], 'the consumer moved on after the failure')
  assert.equal(badResult.status, 'failed')
  assert.equal(badResult.result.outcome, 'error')
  assert.equal(badResult.result.failure.message, 'the first request exploded')
  assert.equal(badResult.result.failure.name, 'Error')
  assert.equal(goodResult.status, 'done')
  assert.equal(goodResult.result.outcome, 'passed')
})

test('retries, duplicate submissions, and restart-resumed requests are idempotent', async () => {
  const workspace = uniqueWorkspace('idempotent')
  const gate = deferred()
  let runs = 0
  const attempts = new Map()
  const queue = new queueModule.IntegrationQueue({
    runner: async (request) => {
      runs += 1
      if (request.task === 'demo/01') await gate.promise
      if (request.task === 'demo/03') {
        const count = (attempts.get('demo/03') ?? 0) + 1
        attempts.set('demo/03', count)
        if (count === 1) throw new Error('first attempt fails')
      }
      return {
        status: 'done',
        result: { outcome: 'passed', message: `finished ${request.task}`, payload: { task: request.task } },
      }
    },
  })
  await queue.start()

  const original = await queue.submit({
    kind: 'integrate',
    workspace,
    feature: 'demo',
    task: 'demo/01',
    submitter: 'session-idem',
  })
  // A duplicate while the request is still queued / running joins the same request.
  const duplicate = await queue.submit({
    kind: 'integrate',
    workspace,
    feature: 'demo',
    task: 'demo/01',
    submitter: 'session-idem',
  })
  assert.equal(duplicate.created, false)
  assert.equal(duplicate.request.id, original.request.id)

  gate.resolve()
  await waitForRequest(queue, original.request.id)
  assert.equal(runs, 1, 'the duplicate never ran the request twice')

  // A duplicate after a completed integration returns the recorded result again.
  const afterDone = await queue.submit({
    kind: 'integrate',
    workspace,
    feature: 'demo',
    task: 'demo/01',
    submitter: 'session-idem',
  })
  assert.equal(afterDone.created, false)
  assert.equal(afterDone.request.id, original.request.id)
  assert.equal(afterDone.request.status, 'done')
  assert.equal(runs, 1)

  const failed = await queue.submit({
    kind: 'integrate',
    workspace,
    feature: 'demo',
    task: 'demo/03',
    submitter: 'session-idem',
  })
  const failedResult = await waitForRequest(queue, failed.request.id)
  assert.equal(failedResult.status, 'failed')
  // A request that ended failed is never joined: the retry is a fresh attempt.
  const retry = await queue.submit({
    kind: 'integrate',
    workspace,
    feature: 'demo',
    task: 'demo/03',
    submitter: 'session-idem',
  })
  assert.equal(retry.created, true)
  assert.notEqual(retry.request.id, failed.request.id)
  const retried = await waitForRequest(queue, retry.request.id)
  assert.equal(retried.status, 'done')
  assert.equal(retried.attempts, 1)

  // A request left `running` by a stopped Host is put back to `queued` on start.
  const restartWorkspace = uniqueWorkspace('resume')
  const statePath = queueModule.integrationQueueStatePath()
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  const now = new Date().toISOString()
  state.workspaces[restartWorkspace] = {
    requests: [
      {
        id: randomUUID(),
        kind: 'integrate',
        workspace: restartWorkspace,
        feature: 'demo',
        task: 'demo/01',
        submitter: 'dead-session',
        status: 'running',
        attempts: 1,
        result: null,
        createdAt: now,
        updatedAt: now,
        startedAt: now,
      },
      {
        id: randomUUID(),
        kind: 'integrate',
        workspace: restartWorkspace,
        feature: 'demo',
        task: 'demo/02',
        submitter: 'dead-session',
        status: 'queued',
        attempts: 0,
        result: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: randomUUID(),
        kind: 'verify',
        workspace: restartWorkspace,
        feature: 'demo',
        task: 'demo/03',
        submitter: 'dead-session',
        status: 'running',
        attempts: 1,
        result: null,
        createdAt: now,
        updatedAt: now,
        startedAt: now,
      },
    ],
  }
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')

  const restartSeen = []
  const restarted = new queueModule.IntegrationQueue({ runner: passThroughRunner(restartSeen) })
  await restarted.start()
  const requests = state.workspaces[restartWorkspace].requests
  const resumed = await waitForRequest(restarted, requests[0].id)
  const queued = await waitForRequest(restarted, requests[1].id)
  const verified = await waitForRequest(restarted, requests[2].id)
  assert.equal(resumed.status, 'done')
  assert.equal(resumed.attempts, 2, 'a request interrupted while running is attempted again after restart')
  assert.equal(queued.status, 'done')
  assert.equal(queued.attempts, 1)
  assert.equal(verified.status, 'done')
  assert.equal(verified.attempts, 2, 'a verification interrupted while running is retried after restart')
  assert.ok(restartSeen.includes('demo/03'), 'the verify lane also resumes after a restart')
})

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

test('a real Host restart resumes persisted task-worktree requests without a model Session', async () => {
  const first = await openRealHost({ keepHome: true })
  const home = first.home
  const workspace = join(home, 'restarted-workspace')
  const ticket = `# 01: Build widget

**What to build:** Build the widget.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** pending

- [ ] Keep this checklist item
`
  try {
    await createWorkbenchWorkspace(workspace, {
      title: 'restart workbench',
      repos: [{ slot: 'repo-a', main: join(home, 'repo-a-main'), branch: 'feature/restart' }],
    })
    const issues = join(workspace, '.scratch', 'demo', 'issues')
    await mkdir(issues, { recursive: true })
    await writeFile(join(issues, '01-first.md'), ticket, 'utf8')
    await writeFile(join(issues, '02-second.md'), ticket.replace('# 01', '# 02'), 'utf8')

    const statePath = join(home, 'data', 'dsh-superagent-workbench', 'integration-queue.json')
    await mkdir(dirname(statePath), { recursive: true })
    const now = new Date().toISOString()
    const firstId = randomUUID()
    const secondId = randomUUID()
    const state = {
      version: 1,
      workspaces: {
        [workspace]: {
          requests: [
            {
              id: firstId,
              kind: 'worktree',
              workspace,
              feature: 'demo',
              task: 'demo/01',
              submitter: 'session-before-restart',
              status: 'queued',
              attempts: 0,
              result: null,
              repos: ['repo-a'],
              createdAt: now,
              updatedAt: now,
            },
            {
              id: secondId,
              kind: 'worktree',
              workspace,
              feature: 'demo',
              task: 'demo/02',
              submitter: 'session-before-restart',
              status: 'running',
              attempts: 1,
              result: null,
              repos: ['repo-a'],
              createdAt: now,
              updatedAt: now,
              startedAt: now,
            },
          ],
        },
      },
    }
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  } finally {
    await first.close()
  }

  const second = await openRealHost({ home })
  try {
    const pluginModule = await import(pathToFileURL(join(second.workspace, 'lib', 'index.js')).href)
    await second.ctx.plugin(pluginModule, pluginModule.Config({}))
    const queues = await import(pathToFileURL(join(second.workspace, 'lib', 'integration-queue.js')).href)
    const worktrees = [
      join(workspace, '.scratch', 'demo', 'worktrees', '01-first', 'repo-a'),
      join(workspace, '.scratch', 'demo', 'worktrees', '02-second', 'repo-a'),
    ]
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      if (await exists(worktrees[0]) && await exists(worktrees[1])) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(await exists(worktrees[0]), true, 'the queued worktree request resumed after restart')
    assert.equal(await exists(worktrees[1]), true, 'the interrupted running request resumed after restart')

    const store = new queues.IntegrationQueueStore()
    let state = await store.read()
    const stateDeadline = Date.now() + 15000
    while (Date.now() < stateDeadline) {
      const requests = state.workspaces[workspace]?.requests ?? []
      if (requests.length === 2
        && requests.every(request => ['done', 'blocked', 'failed'].includes(request.status))) break
      await new Promise(resolve => setTimeout(resolve, 20))
      state = await store.read()
    }
    const [one, two] = state.workspaces[workspace].requests
    assert.equal(one.status, 'done')
    assert.equal(one.attempts, 1)
    assert.equal(two.status, 'done')
    assert.equal(two.attempts, 2, 'the interrupted attempt was counted again on resume')
  } finally {
    await second.close()
  }
})

test('a terminal listener observes each finished request once, with its persisted result', async () => {
  const workspace = uniqueWorkspace('terminal-listener')
  const seen = []
  const queue = new queueModule.IntegrationQueue({ runner: passThroughRunner() })
  const dispose = queue.onTerminal(request => { seen.push(request) })
  try {
    await queue.start()
    const submitted = await queue.submit({
      kind: 'integrate',
      workspace,
      feature: 'demo',
      task: 'demo/01',
      submitter: 'session-listener',
    })
    await waitForRequest(queue, submitted.request.id)
    assert.equal(seen.length, 1, 'the listener runs once for the terminal request')
    assert.equal(seen[0].id, submitted.request.id)
    assert.equal(seen[0].status, 'done')
    assert.equal(seen[0].submitter, 'session-listener')
    assert.equal(seen[0].result.outcome, 'passed')
    assert.equal(typeof seen[0].result.message, 'string')
  } finally {
    dispose()
  }
})

test('verify lane claims a blocked-ticket retry before an earlier closeout, and aging with a fake clock', async () => {
  const workspace = uniqueWorkspace('verify-priority')
  let nowMs = Date.UTC(2026, 11, 22, 10, 0, 0)
  const seen = []
  const gate = deferred()
  const queue = new queueModule.IntegrationQueue({
    now: () => nowMs,
    runner: async (request) => {
      seen.push(request.task)
      if (seen.length === 1) await gate.promise
      return { status: 'done', result: { outcome: 'passed', message: `finished ${request.task}` } }
    },
  })
  await queue.start()
  const blocker = await queue.submit({
    kind: 'verify', workspace, feature: 'demo', task: 'demo/00', submitter: 'session-verify-priority',
  })
  await waitFor(() => seen.length === 1, 'the blocking verification to start')
  nowMs += 1000
  const closeout = await queue.submit({
    kind: 'verify', workspace, feature: 'demo', task: 'demo/03', submitter: 'session-verify-priority', closeout: true,
  })
  nowMs += 1000
  const retry = await queue.submit({
    kind: 'verify', workspace, feature: 'demo', task: 'demo/01', submitter: 'session-verify-priority',
  })
  gate.resolve()
  for (const submitted of [blocker, closeout, retry]) await waitForRequest(queue, submitted.request.id)
  assert.deepEqual(seen, ['demo/00', 'demo/01', 'demo/03'],
    'the blocked-ticket retry (P0) is claimed before the earlier closeout (P1)')

  // Aging: with a fake clock, a closeout that has waited a full interval rises
  // above a retry submitted after it.
  const agingWorkspace = uniqueWorkspace('verify-priority-aging')
  let agingMs = Date.UTC(2026, 11, 22, 11, 0, 0)
  const agingSeen = []
  const agingGate = deferred()
  const agingQueue = new queueModule.IntegrationQueue({
    now: () => agingMs,
    runner: async (request) => {
      agingSeen.push(request.task)
      if (agingSeen.length === 1) await agingGate.promise
      return { status: 'done', result: { outcome: 'passed', message: `finished ${request.task}` } }
    },
  })
  await agingQueue.start()
  const agingBlocker = await agingQueue.submit({
    kind: 'verify', workspace: agingWorkspace, feature: 'demo', task: 'demo/20', submitter: 'session-verify-priority',
  })
  await waitFor(() => agingSeen.length === 1, 'the aging blocker to start')
  agingMs += 1000
  const agedCloseout = await agingQueue.submit({
    kind: 'verify',
    workspace: agingWorkspace,
    feature: 'demo',
    task: 'demo/23',
    submitter: 'session-verify-priority',
    closeout: true,
  })
  const agedCloseoutCreatedAt = agingMs
  agingMs = agedCloseoutCreatedAt + queueModule.VERIFY_AGING_INTERVAL_MS
  const freshRetry = await agingQueue.submit({
    kind: 'verify', workspace: agingWorkspace, feature: 'demo', task: 'demo/21', submitter: 'session-verify-priority',
  })
  agingGate.resolve()
  for (const submitted of [agingBlocker, agedCloseout, freshRetry]) {
    await waitForRequest(agingQueue, submitted.request.id)
  }
  assert.deepEqual(agingSeen, ['demo/20', 'demo/23', 'demo/21'],
    'a closeout that waited the full aging interval is claimed before a fresh retry')
})

test('ensureScheduled picks up a queued request with no live pump and never runs it twice', async () => {
  const workspace = uniqueWorkspace('ensure-scheduled')
  const seen = []
  const gate = deferred()
  const queue = new queueModule.IntegrationQueue({
    runner: async (request) => {
      seen.push(request.task)
      await gate.promise
      return { status: 'done', result: { outcome: 'passed', message: `finished ${request.task}` } }
    },
  })
  await queue.start()

  // A persisted queued request (attempts 0) whose in-memory pump is gone: the
  // state a consumer that threw / never ran leaves behind. Seeding it directly
  // bypasses submit(), so no pump is created for it.
  const seeded = await new queueModule.IntegrationQueueStore().run((state) => {
    const at = new Date().toISOString()
    const request = {
      id: 'req-lost-pump',
      kind: 'integrate',
      workspace,
      feature: 'demo',
      task: 'demo/01',
      submitter: 'session-ensure-scheduled',
      status: 'queued',
      attempts: 0,
      result: null,
      createdAt: at,
      updatedAt: at,
    }
    state.workspaces[workspace] = { requests: [request] }
    return request
  })
  assert.equal((await queue.get(seeded.id)).attempts, 0, 'nothing claimed the seeded request yet')

  await queue.ensureScheduled(workspace, 'integration')
  await waitFor(() => seen.length === 1, 'the re-armed pump to claim the queued request')
  const running = await queue.get(seeded.id)
  assert.equal(running.status, 'running')
  assert.equal(running.attempts, 1, 'the re-scheduled pump claims the request exactly once')

  // Idempotent while the pump is alive: repeated ensure calls start no second
  // consumer and claim the same request no second time.
  await queue.ensureScheduled(workspace, 'integration')
  await queue.ensureScheduled(workspace, 'integration')
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual(seen, ['demo/01'], 'no second consumer claimed the same request')
  assert.equal((await queue.get(seeded.id)).attempts, 1)

  gate.resolve()
  const done = await waitForRequest(queue, seeded.id)
  assert.equal(done.status, 'done')
  assert.equal(done.attempts, 1, 'the request ran exactly once')
  assert.deepEqual(seen, ['demo/01'])
  await queue.ensureScheduled(workspace, 'integration')
  assert.deepEqual(seen, ['demo/01'], 'a terminal request is not scheduled again')
  queue.stop()
})

test('a pump exception is written to the bounded data-dir log and ensureScheduled re-arms the consumer', async () => {
  const workspace = uniqueWorkspace('pump-exception')
  class FailOnceClaimStore extends queueModule.IntegrationQueueStore {
    constructor() {
      super()
      this.calls = 0
    }

    async run(mutate) {
      this.calls += 1
      if (this.calls === 2) throw new Error('injected queue state write failure')
      return await super.run(mutate)
    }
  }
  const warnings = []
  const queue = new queueModule.IntegrationQueue({
    store: new FailOnceClaimStore(),
    log: message => warnings.push(message),
    runner: async () => ({ status: 'done', result: { outcome: 'passed', message: 'finished' } }),
  })
  const { request } = await queue.submit({
    kind: 'integrate',
    workspace,
    feature: 'demo',
    task: 'demo/01',
    submitter: 'session-pump-exception',
  })
  await waitFor(
    () => warnings.some(message => message.includes('integration queue consumer')),
    'the failed pump to be reported',
  )
  const failed = await queue.get(request.id)
  assert.equal(failed.status, 'queued', 'the thrown claim leaves the request queued')
  assert.equal(failed.attempts, 0, 'the claim never counted an attempt')

  const logPath = queueModule.integrationQueueErrorLogPath()
  let logText = ''
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    try {
      logText = await readFile(logPath, 'utf8')
      if (logText.includes('injected queue state write failure')) break
    } catch {
      // The log is written asynchronously after the failure was reported.
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.match(logText, /integration queue consumer for /)
  assert.match(logText, /injected queue state write failure/)
  assert.ok((await stat(logPath)).size <= queueModule.INTEGRATION_QUEUE_ERROR_LOG_LIMIT_BYTES,
    'the data-dir failure log stays bounded')

  await queue.ensureScheduled(workspace, 'integration')
  const done = await waitForRequest(queue, request.id)
  assert.equal(done.status, 'done')
  assert.equal(done.attempts, 1, 'the re-armed consumer claimed the request once')
  queue.stop()
})
