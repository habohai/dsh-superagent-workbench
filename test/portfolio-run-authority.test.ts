import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS,
  PortfolioRunAuthorityStore,
  createPortfolioRunAuthority,
  describePortfolioRunAuthorityScope,
  grantPortfolioRunAuthority,
  portfolioRunAuthorityStatePath,
  resolvePortfolioRunAuthorization,
  revokePortfolioRunAuthority,
  runAuthorityCovers,
} from '../src/portfolio-run-authority.js'
import type {
  PortfolioRunAuthorityRecord,
  PortfolioRunAuthorityState,
} from '../src/portfolio-run-authority.js'

const NOW = Date.parse('2026-12-18T00:00:00.000Z')

function granted(scope: Parameters<typeof createPortfolioRunAuthority>[0]['scope'] = {
  kind: 'selected',
  items: [{ workspace: '/ws/one', feature: 'alpha' }],
}): PortfolioRunAuthorityRecord {
  return createPortfolioRunAuthority({ scope, grantedBy: 'human:owner', now: NOW })
}

function stateWith(authority: PortfolioRunAuthorityRecord): PortfolioRunAuthorityState {
  return { version: 1, authority }
}

test('a grant records one active, non-expiring run authority with its scope and granter', () => {
  const record = granted()
  assert.equal(record.status, 'active')
  assert.equal(record.grantedBy, 'human:owner')
  assert.equal(record.grantedAt, new Date(NOW).toISOString())
  assert.equal(record.updatedAt, record.grantedAt)
  assert.equal('expiresAt' in record, false, 'the run authority never expires')
  assert.deepEqual(record.scope, {
    kind: 'selected',
    items: [{ workspace: '/ws/one', feature: 'alpha' }],
  })
  assert.equal(runAuthorityCovers(record, '/ws/one', 'alpha'), true)
  assert.equal(runAuthorityCovers(record, '/ws/one', 'beta'), false)
  assert.equal(runAuthorityCovers(record, '/ws/two', 'alpha'), false)
  assert.match(describePortfolioRunAuthorityScope(record.scope), /\/ws\/one alpha/u)
})

test('an all scope covers every Workspace feature and a revoked authority covers nothing', () => {
  const all = granted({ kind: 'all' })
  assert.equal(runAuthorityCovers(all, '/ws/one', 'alpha'), true)
  assert.equal(runAuthorityCovers(all, '/ws/two', 'beta'), true)
  assert.match(describePortfolioRunAuthorityScope(all.scope), /all features of every known Workspace/u)

  const state = stateWith(all)
  const revoked = revokePortfolioRunAuthority(state, { revokedBy: 'human:owner', now: NOW + 1000 })
  assert.ok(revoked)
  assert.equal(revoked.status, 'revoked')
  assert.equal(revoked.revokedAt, new Date(NOW + 1000).toISOString())
  assert.equal(revoked.revokedBy, 'human:owner')
  assert.equal(runAuthorityCovers(revoked, '/ws/two', 'beta'), false)

  // A repeated revoke is idempotent and keeps the first revoke time.
  const again = revokePortfolioRunAuthority(state, { revokedBy: 'someone-else', now: NOW + 2000 })
  assert.equal(again?.revokedAt, revoked.revokedAt)
  assert.equal(again?.revokedBy, 'human:owner')
})

test('the controller start authorization is the union of the run authority and batch items', () => {
  const authority = granted()

  const authorityOnly = resolvePortfolioRunAuthorization({
    authority,
    workspace: '/ws/one',
    feature: 'alpha',
    batchAuthorized: false,
  })
  assert.equal(authorityOnly.allowed, true)
  assert.equal(authorityOnly.allowed ? authorityOnly.basis : '', 'authority')

  const batchOnly = resolvePortfolioRunAuthorization({
    authority,
    workspace: '/ws/two',
    feature: 'beta',
    batchAuthorized: true,
  })
  assert.equal(batchOnly.allowed, true)
  assert.equal(batchOnly.allowed ? batchOnly.basis : '', 'batch')

  const both = resolvePortfolioRunAuthorization({
    authority,
    workspace: '/ws/one',
    feature: 'alpha',
    batchAuthorized: true,
  })
  assert.equal(both.allowed, true)
  assert.equal(both.allowed ? both.basis : '', 'authority+batch')

  const neither = resolvePortfolioRunAuthorization({
    authority,
    workspace: '/ws/two',
    feature: 'beta',
    batchAuthorized: false,
  })
  assert.equal(neither.allowed, false)
  assert.match(neither.allowed ? '' : neither.reason, /only inside its durable run authority/u)
  assert.match(neither.allowed ? '' : neither.reason, /authorized batch/u)
  assert.match(neither.allowed ? '' : neither.reason, /\(\/ws\/two, beta\)/u)
  assert.match(neither.allowed ? '' : neither.reason, /covers \/ws\/one alpha/u)
})

test('a revoked run authority still lets a batch item start but refuses an authority-only pair', () => {
  const state = stateWith(granted())
  revokePortfolioRunAuthority(state, { revokedBy: 'human:owner', now: NOW + 1000 })

  const authorityOnly = resolvePortfolioRunAuthorization({
    authority: state.authority,
    workspace: '/ws/one',
    feature: 'alpha',
    batchAuthorized: false,
  })
  assert.equal(authorityOnly.allowed, false)
  assert.match(authorityOnly.allowed ? '' : authorityOnly.reason, /revoked at/u)

  const batched = resolvePortfolioRunAuthorization({
    authority: state.authority,
    workspace: '/ws/one',
    feature: 'alpha',
    batchAuthorized: true,
  })
  assert.equal(batched.allowed, true)
  assert.equal(batched.allowed ? batched.basis : '', 'batch')
})

test('a malformed or empty selected scope is refused at grant time', () => {
  assert.throws(
    () => granted({ kind: 'selected', items: [] }),
    /at least one \(workspace, feature\) pair/u,
  )
  assert.throws(
    () => createPortfolioRunAuthority({ scope: { kind: 'all' }, grantedBy: '   ' }),
    /non-empty grantedBy/u,
  )
})

test('the run authority is persisted atomically and survives a fresh store', async () => {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'run-authority-store-'))
  process.env.DSH_HOME = home
  try {
    assert.match(portfolioRunAuthorityStatePath().replaceAll('\\', '/'), /portfolio-run-authority\.json$/u)
    const directory = join(home, 'data', 'dsh-superagent-workbench')

    const store = new PortfolioRunAuthorityStore()
    assert.deepEqual(await store.read(), { version: 1 }, 'no file yet means no authority')

    const stored = await store.run(async (state) => grantPortfolioRunAuthority(state, {
      scope: { kind: 'all' },
      grantedBy: 'human:owner',
      now: NOW,
    }))
    assert.equal(stored.status, 'active')

    // A fresh store (the next controller call, or after a Host restart) reads the file.
    const reread = await new PortfolioRunAuthorityStore().read()
    assert.equal(reread.authority?.id, stored.id)
    assert.equal(reread.authority?.grantedBy, 'human:owner')
    assert.deepEqual(reread.authority?.scope, { kind: 'all' })

    // The write is one atomic file: the body parses and no temporary file remains.
    const entries = await readdir(directory)
    assert.deepEqual(entries.sort(), ['portfolio-run-authority.json'])
    const body = await readFile(join(directory, 'portfolio-run-authority.json'), 'utf8')
    assert.equal(JSON.parse(body).authority.id, stored.id)
    assert.equal(body.endsWith('\n'), true)

    // A throwing mutation leaves the previous record untouched.
    await assert.rejects(store.run(async (state) => {
      state.authority = undefined
      throw new Error('boom')
    }), /boom/u)
    assert.equal((await store.read()).authority?.id, stored.id)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})

test('concurrent run-authority mutations are serialized', async () => {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'run-authority-serial-'))
  process.env.DSH_HOME = home
  try {
    const store = new PortfolioRunAuthorityStore()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let observed: string | undefined
    const first = store.run(async (state) => {
      grantPortfolioRunAuthority(state, { scope: { kind: 'all' }, grantedBy: 'first', now: NOW })
      await gate
    })
    const second = store.run(async (state) => {
      observed = state.authority?.grantedBy
      grantPortfolioRunAuthority(state, {
        scope: { kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] },
        grantedBy: 'second',
        now: NOW + 1000,
      })
    })
    release()
    await Promise.all([first, second])
    assert.equal(observed, 'first', 'the second mutation reads the first one\'s committed state')
    const reread = await new PortfolioRunAuthorityStore().read()
    assert.equal(reread.authority?.grantedBy, 'second')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})

test('a corrupt or unsupported run-authority file is reported instead of ignored', async () => {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'run-authority-corrupt-'))
  process.env.DSH_HOME = home
  try {
    const target = portfolioRunAuthorityStatePath()
    const store = new PortfolioRunAuthorityStore()
    await mkdir(join(home, 'data', 'dsh-superagent-workbench'), { recursive: true })

    await writeFile(target, '{not json', 'utf8')
    await assert.rejects(store.read(), /not valid JSON/u)

    await writeFile(target, JSON.stringify({ version: 2 }), 'utf8')
    await assert.rejects(store.read(), /unsupported shape/u)

    await writeFile(target, JSON.stringify({
      version: 1,
      authority: { id: 'x', scope: { kind: 'all' }, grantedBy: 'human', grantedAt: 'now', status: 'bogus' },
    }), 'utf8')
    await assert.rejects(store.read(), /unsupported shape/u)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})

test('the spec open questions are recorded as pending, not decided', () => {
  assert.equal(PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS.length, 5)
  const joined = PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS.join(' ')
  assert.match(joined, /command name/u)
  assert.match(joined, /selection UI/u)
  assert.match(joined, /who may grant/u)
  assert.match(joined, /"ready" predicate/u)
  assert.match(joined, /precedence \/ de-duplication/u)
})
