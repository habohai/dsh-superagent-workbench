import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  DELIVERY_SUMMARY_STATE_VERSION,
  DELIVERY_SUMMARY_TEXT_LIMIT,
  DELIVERY_SUMMARY_TITLE_LIMIT,
  DeliverySummaryError,
  DeliverySummaryStore,
  deliverySummaryKey,
  deliverySummaryStatePath,
  emptyDeliverySummaryState,
  findDeliverySummary,
  upsertDeliverySummary,
} from '../src/delivery-notes.js'

const WORKSPACE = '/workspace/demo'
const FEATURE = 'human-friendly-notifications'

async function temporaryStore(): Promise<{ dir: string; file: string; store: DeliverySummaryStore }> {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-notes-'))
  const file = join(dir, 'delivery-summaries.json')
  return { dir, file, store: new DeliverySummaryStore(file) }
}

test('the delivery-summary file lives in the plugin data directory and starts empty', () => {
  assert.match(deliverySummaryStatePath(), /delivery-summaries\.json$/u)
  assert.deepEqual(emptyDeliverySummaryState(), {
    version: DELIVERY_SUMMARY_STATE_VERSION,
    summaries: {},
  })
  assert.equal(findDeliverySummary(emptyDeliverySummaryState(), {
    workspace: WORKSPACE,
    feature: FEATURE,
  }), undefined, 'no record means the Domain Lead has not written the delivery text yet')
})

test('upsert creates, then updates in place, keeping one record per workspace and feature', () => {
  const state = emptyDeliverySummaryState()
  const created = upsertDeliverySummary(state, {
    workspace: WORKSPACE,
    feature: FEATURE,
    title: '登录改造已完成',
    summary: '新的登录流程已经上线，旧入口仍然可用。',
    by: 'dl-session',
    at: '2026-12-21T10:00:00.000Z',
  })
  assert.equal(created.created, true)
  assert.equal(created.changed, true)
  assert.equal(Object.keys(state.summaries).length, 1)
  assert.deepEqual(created.summary, {
    workspace: WORKSPACE,
    feature: FEATURE,
    title: '登录改造已完成',
    summary: '新的登录流程已经上线，旧入口仍然可用。',
    by: 'dl-session',
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:00.000Z',
  })
  assert.equal(deliverySummaryKey({ workspace: WORKSPACE, feature: FEATURE }), `${WORKSPACE}\u0000${FEATURE}`)

  const rewritten = upsertDeliverySummary(state, {
    workspace: WORKSPACE,
    feature: FEATURE,
    title: '登录改造与回滚都已完成',
    summary: '登录改造上线，旧入口仍可用，回滚路径也验证通过。',
    by: 'dl-session',
    at: '2026-12-21T11:00:00.000Z',
  })
  assert.equal(rewritten.created, false)
  assert.equal(rewritten.changed, true)
  assert.equal(Object.keys(state.summaries).length, 1, 'an update never adds a second record')
  assert.equal(rewritten.summary.createdAt, '2026-12-21T10:00:00.000Z')
  assert.equal(rewritten.summary.updatedAt, '2026-12-21T11:00:00.000Z')

  const unchanged = upsertDeliverySummary(state, {
    workspace: WORKSPACE,
    feature: FEATURE,
    title: '登录改造与回滚都已完成',
    summary: '登录改造上线，旧入口仍可用，回滚路径也验证通过。',
    by: 'dl-session',
    at: '2026-12-21T12:00:00.000Z',
  })
  assert.equal(unchanged.changed, false)
  assert.equal(unchanged.summary.updatedAt, '2026-12-21T11:00:00.000Z',
    'rewriting the same text does not move the timestamp')
})

test('a title or summary must be non-empty, single-line and short enough for a phone message', () => {
  const state = emptyDeliverySummaryState()
  const base = {
    workspace: WORKSPACE,
    feature: FEATURE,
    by: 'dl-session',
  }
  assert.throws(
    () => upsertDeliverySummary(state, { ...base, title: '   ', summary: 'x' }),
    (error: unknown) => error instanceof DeliverySummaryError && /title must be non-empty/u.test(error.message),
  )
  assert.throws(
    () => upsertDeliverySummary(state, { ...base, title: 'ok', summary: '' }),
    /summary must be non-empty/u,
  )
  assert.throws(
    () => upsertDeliverySummary(state, { ...base, title: 'two\nlines', summary: 'x' }),
    /single line/u,
    'a line break would break the three-line message',
  )
  assert.throws(
    () => upsertDeliverySummary(state, {
      ...base,
      title: 'x'.repeat(DELIVERY_SUMMARY_TITLE_LIMIT + 1),
      summary: 'x',
    }),
    /the limit is 120/u,
  )
  assert.throws(
    () => upsertDeliverySummary(state, {
      ...base,
      title: 'ok',
      summary: 'x'.repeat(DELIVERY_SUMMARY_TEXT_LIMIT + 1),
    }),
    /the limit is 600/u,
  )
  assert.deepEqual(state.summaries, {}, 'a refused write leaves the state untouched')
})

test('the store persists the record atomically and reads it back', async () => {
  const { dir, file, store } = await temporaryStore()
  try {
    assert.deepEqual(await store.read(), emptyDeliverySummaryState(),
      'a missing file is the normal "no delivery text yet" state')

    const written = await store.upsert({
      workspace: WORKSPACE,
      feature: FEATURE,
      title: '登录改造已完成',
      summary: '新的登录流程已经上线。',
      by: 'dl-session',
      at: '2026-12-21T10:00:00.000Z',
    })
    assert.equal(written.created, true)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
      version: 1,
      summaries: {
        [deliverySummaryKey({ workspace: WORKSPACE, feature: FEATURE })]: written.summary,
      },
    })
    assert.deepEqual(await store.get({ workspace: WORKSPACE, feature: FEATURE }), written.summary)
    assert.equal(await store.get({ workspace: WORKSPACE, feature: 'other' }), undefined)

    await store.upsert({
      workspace: WORKSPACE,
      feature: FEATURE,
      title: '登录改造已完成（含回滚）',
      summary: '新的登录流程已经上线，旧入口与回滚路径都验证通过。',
      by: 'dl-session',
      at: '2026-12-21T11:00:00.000Z',
    })
    const readBack = await store.get({ workspace: WORKSPACE, feature: FEATURE })
    assert.equal(readBack?.title, '登录改造已完成（含回滚）')
    assert.equal(readBack?.updatedAt, '2026-12-21T11:00:00.000Z')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a malformed delivery-summary file is a readable error, never a silent reset', async () => {
  const { dir, file, store } = await temporaryStore()
  try {
    await writeFile(file, '{not json', 'utf8')
    await assert.rejects(() => store.read(), /not valid JSON/u)

    await writeFile(file, JSON.stringify({ version: 2, summaries: {} }), 'utf8')
    await assert.rejects(() => store.read(), /unsupported version/u)

    await writeFile(file, JSON.stringify({
      version: 1,
      summaries: { a: { workspace: WORKSPACE, feature: FEATURE, title: '', summary: 'x', by: 'dl', createdAt: 'a', updatedAt: 'a' } },
    }), 'utf8')
    await assert.rejects(() => store.read(), /title must be non-empty/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
