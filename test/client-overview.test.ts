import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWorkspaceOverviewStore } from '../src/client/overview.js'

function emptyOverview() {
  return { workspaces: [], init: { found: false } }
}

test('the overview store shares one in-flight read and reuses its cache', async () => {
  let calls = 0
  const store = createWorkspaceOverviewStore(async () => {
    calls += 1
    return emptyOverview()
  })
  const [first, second] = await Promise.all([store.load('session-a'), store.load('session-a')])
  assert.strictEqual(first, second)
  assert.equal(calls, 1, 'concurrent consumers share one overview command')
  const cached = await store.load('session-a')
  assert.strictEqual(cached, first)
  assert.equal(calls, 1, 'the cached overview is reused')

  store.invalidate('session-a')
  const reloaded = await store.load('session-a')
  assert.notStrictEqual(reloaded, first)
  assert.equal(calls, 2, 'invalidation forces a fresh read')
})

test('the overview store reads each Session separately and force-refreshes', async () => {
  const requests: Array<string | undefined> = []
  const store = createWorkspaceOverviewStore(async (sessionId) => {
    requests.push(sessionId)
    return emptyOverview()
  })
  await store.load('session-a')
  await store.load('session-b')
  await store.load('session-a')
  assert.deepEqual(requests, ['session-a', 'session-b', 'session-a'])

  await store.load('session-c')
  await store.load('session-c', true)
  assert.equal(requests.filter(session => session === 'session-c').length, 2)
})
