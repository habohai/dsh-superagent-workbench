import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  RETRO_CANDIDATE_STATUSES,
  RetroLedgerError,
  RetroLedgerStore,
  defaultRetroLedger,
  normalizeRetroLedger,
  readRetroLedger,
  retroDueHint,
  retroLedgerPath,
  retroReadModel,
} from '../src/retro-ledger.js'
import type { RetroCandidate, RetroLedger } from '../src/retro-ledger.js'

async function withHome<T>(label: string, run: (home: string) => Promise<T>): Promise<T> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

function candidate(overrides: Partial<RetroCandidate> = {}): RetroCandidate {
  return {
    id: 'candidate-01',
    fingerprint: 'AGENTS.md:write-scope-note',
    evidence: 'demo/01 and demo/02 both lost the same write-scope file',
    landing: 'AGENTS.md — Task and Worker section',
    cost: 'one paragraph in the existing document',
    status: 'open',
    time: '2026-12-24T10:00:00.000Z',
    ...overrides,
  }
}

function ledger(overrides: Partial<RetroLedger> = {}): RetroLedger {
  return { version: 1, candidates: [], ...overrides }
}

async function writeLedgerFile(home: string, value: unknown): Promise<void> {
  const path = join(home, 'data', 'dsh-superagent-workbench', 'retro.json')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof value === 'string' ? value : `${JSON.stringify(value)}\n`, 'utf8')
}

test('the ledger path is the plugin data directory retro.json', async () => {
  await withHome('retro-ledger-path', async (home) => {
    assert.equal(
      retroLedgerPath(),
      join(home, 'data', 'dsh-superagent-workbench', 'retro.json'),
    )
  })
})

test('a missing ledger reads as the default and is not created by the read', async () => {
  await withHome('retro-ledger-default', async (home) => {
    const store = new RetroLedgerStore()
    assert.deepEqual(await store.read(), { version: 1, candidates: [] })
    assert.deepEqual(await readRetroLedger(), defaultRetroLedger())
    const entries = await readdir(join(home, 'data')).catch(() => [])
    assert.deepEqual(entries, [], 'reading the default ledger writes nothing')
    assert.notEqual(defaultRetroLedger(), defaultRetroLedger(), 'the default is a fresh object')
  })
})

test('ledger candidates and lastRetroAt round-trip through the atomic store', async () => {
  await withHome('retro-ledger-roundtrip', async (home) => {
    const store = new RetroLedgerStore()
    const value: RetroLedger = ledger({
      lastRetroAt: '2026-12-24T12:00:00.000Z',
      candidates: [
        candidate(),
        candidate({
          id: 'candidate-02',
          fingerprint: 'skill:workspace-retro:evidence-format',
          status: 'rejected',
          reason: 'the existing evidence line is already enough',
          time: '2026-12-24T11:30:00.000Z',
        }),
        candidate({
          id: 'candidate-03',
          status: 'accepted',
          reason: 'docs change accepted and landed',
          time: '2026-12-24T11:45:00.000Z',
        }),
      ],
    })
    await store.run((state) => {
      state.lastRetroAt = value.lastRetroAt
      state.candidates = value.candidates
    })

    assert.deepEqual(await store.read(), value)
    const raw = await readFile(retroLedgerPath(), 'utf8')
    assert.deepEqual(JSON.parse(raw), value)
    assert.ok(raw.endsWith('\n'), 'the file ends with a newline')
    const files = await readdir(dirname(retroLedgerPath()))
    assert.deepEqual(files, ['retro.json'], 'no temporary file is left behind')

    // A later decision updates the same candidate in place and round-trips.
    await store.run((state) => {
      const target = state.candidates.find(entry => entry.id === 'candidate-01')
      assert.ok(target)
      target.status = 'accepted'
      target.reason = 'landed in the AGENTS.md paragraph'
      target.time = '2026-12-24T13:00:00.000Z'
    })
    const afterDecision = await store.read()
    assert.equal(afterDecision.candidates[0]?.status, 'accepted')
    assert.equal(afterDecision.candidates[0]?.reason, 'landed in the AGENTS.md paragraph')
    assert.equal(afterDecision.lastRetroAt, value.lastRetroAt)
    assert.equal(afterDecision.candidates.length, 3)

    // A candidate may be saved without a reason (open) and with one (decided).
    await store.run((state) => {
      state.candidates.push(candidate({ id: 'candidate-04' }))
    })
    assert.equal((await store.read()).candidates.at(-1)?.reason, undefined)
  })
})

test('an invalid ledger write leaves the previous file byte-identical', async () => {
  await withHome('retro-ledger-invalid-write', async () => {
    const store = new RetroLedgerStore()
    await store.run((state) => {
      state.lastRetroAt = '2026-12-24T12:00:00.000Z'
      state.candidates.push(candidate())
    })
    const before = await readFile(retroLedgerPath(), 'utf8')

    await assert.rejects(
      () => store.run((state) => {
        state.candidates.push(candidate({
          id: 'candidate-02',
          status: 'maybe' as unknown as RetroCandidate['status'],
        }))
      }),
      RetroLedgerError,
    )
    assert.equal(await readFile(retroLedgerPath(), 'utf8'), before,
      'a rejected state is never written')

    await assert.rejects(
      () => store.run((state) => {
        state.candidates[0]!.landing = '   '
      }),
      RetroLedgerError,
    )
    assert.equal(await readFile(retroLedgerPath(), 'utf8'), before)

    await assert.rejects(
      () => store.run(() => {
        throw new Error('callback refuses to commit')
      }),
      /callback refuses to commit/,
    )
    assert.equal(await readFile(retroLedgerPath(), 'utf8'), before,
      'a throwing callback leaves the ledger unchanged')
    assert.deepEqual((await store.read()).candidates.map(entry => entry.id), ['candidate-01'])
  })
})

test('invalid ledger files are rejected instead of being read as defaults', async () => {
  await withHome('retro-ledger-invalid-read', async (home) => {
    const store = new RetroLedgerStore()
    await writeLedgerFile(home, '{ not json')
    await assert.rejects(() => store.read(), (error: unknown) => (
      error instanceof RetroLedgerError
      && error.code === 'invalid-ledger'
      && /not valid JSON/.test(error.message)
      && error.message.includes('retro.json')
    ))

    for (const invalid of [
      null,
      [],
      'nope',
      { version: 2, candidates: [] },
      { version: 1, candidates: 'nope' },
      { version: 1, candidates: [null] },
      { version: 1, candidates: [{ ...candidate(), status: 'maybe' }] },
      { version: 1, candidates: [{ ...candidate(), landing: '' }] },
      { version: 1, candidates: [{ ...candidate(), evidence: ' ' }] },
      { version: 1, candidates: [{ ...candidate(), cost: 3 }] },
      { version: 1, candidates: [{ ...candidate(), id: ' ' }] },
      { version: 1, candidates: [{ ...candidate(), fingerprint: '' }] },
      { version: 1, candidates: [{ ...candidate(), time: 'yesterday' }] },
      { version: 1, candidates: [{ ...candidate(), reason: '' }] },
      { version: 1, candidates: [candidate(), candidate()] },
      { version: 1, lastRetroAt: 'not-a-time', candidates: [] },
    ]) {
      assert.throws(() => normalizeRetroLedger(invalid), RetroLedgerError,
        `rejects ${JSON.stringify(invalid)}`)
    }
  })
})

test('normalize accepts the documented candidate statuses and absent optional fields', () => {
  assert.deepEqual([...RETRO_CANDIDATE_STATUSES], ['accepted', 'rejected', 'open'])
  assert.deepEqual(normalizeRetroLedger({ version: 1 }), { version: 1, candidates: [] })
  assert.deepEqual(normalizeRetroLedger({ version: 1, lastRetroAt: null }), {
    version: 1,
    candidates: [],
  })
  for (const status of RETRO_CANDIDATE_STATUSES) {
    const normalized = normalizeRetroLedger({
      version: 1,
      candidates: [{ ...candidate(), status, reason: status === 'open' ? undefined : 'because' }],
    })
    assert.equal(normalized.candidates[0]?.status, status)
  }
  assert.equal(
    normalizeRetroLedger({ version: 1, candidates: [{ ...candidate(), extra: true }] })
      .candidates[0]?.id,
    'candidate-01',
    'an unknown extra field does not invalidate a known candidate',
  )
})

test('the due read model counts done features after the cursor and hints only when due', () => {
  const features = [
    { feature: 'alpha', stage: 'done', doneAt: '2026-12-01T00:00:00.000Z' },
    { feature: 'beta', stage: 'done', doneAt: '2026-12-05T00:00:00.000Z' },
    { feature: 'gamma', stage: 'unreviewed', doneAt: '2026-12-09T00:00:00.000Z' },
  ]

  const withoutCursor = retroReadModel({ lastRetroAt: null, features, language: 'en' })
  assert.deepEqual(withoutCursor, {
    lastRetroAt: null,
    doneSince: 2,
    hint: 'Since the last retro, 2 features became done; you can run /workspace-retro.',
  })

  const afterFirst = retroReadModel({
    lastRetroAt: '2026-12-03T00:00:00.000Z',
    features,
    language: 'zh',
  })
  assert.deepEqual(afterFirst, {
    lastRetroAt: '2026-12-03T00:00:00.000Z',
    doneSince: 1,
    hint: '自上次 retro 后 1 个 feature done，可 /workspace-retro',
  })

  // Equal to the latest doneAt is not "after": nothing is due and no hint.
  const latest = retroReadModel({
    lastRetroAt: '2026-12-05T00:00:00.000Z',
    features,
    language: 'en',
  })
  assert.deepEqual(latest, { lastRetroAt: '2026-12-05T00:00:00.000Z', doneSince: 0 })

  const future = retroReadModel({
    lastRetroAt: '2026-12-31T00:00:00.000Z',
    features,
    language: 'zh',
  })
  assert.equal(future.doneSince, 0)
  assert.equal(future.hint, undefined)
})

test('the shared hint helper has zh and en wording and is silent for a non-positive count', () => {
  assert.equal(
    retroDueHint(3, 'zh'),
    '自上次 retro 后 3 个 feature done，可 /workspace-retro',
  )
  assert.equal(
    retroDueHint(3, 'en'),
    'Since the last retro, 3 features became done; you can run /workspace-retro.',
  )
  assert.equal(
    retroDueHint(1, 'en'),
    'Since the last retro, 1 feature became done; you can run /workspace-retro.',
  )
  assert.equal(retroDueHint(0, 'en'), undefined)
  assert.equal(retroDueHint(0, 'zh'), undefined)
  assert.equal(retroDueHint(-1, 'zh'), undefined)
  assert.equal(retroDueHint(1.5, 'zh'), undefined)
})

test('a done feature without a recorded doneAt is not due once a cursor exists', () => {
  const read = retroReadModel({
    lastRetroAt: '2026-12-01T00:00:00.000Z',
    features: [{ feature: 'unknown-time', stage: 'done' }],
    language: 'en',
  })
  assert.equal(read.doneSince, 0)
  assert.equal(read.hint, undefined)
  assert.equal(
    retroReadModel({
      lastRetroAt: null,
      features: [{ feature: 'unknown-time', stage: 'done' }],
      language: 'en',
    }).doneSince,
    1,
    'without a cursor every done feature counts',
  )
})
