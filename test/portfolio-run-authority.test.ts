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
  removePortfolioRunAuthorityScopeItem,
  resolvePortfolioRunAuthorization,
  revokePortfolioRunAuthority,
  runAuthorityCovers,
} from '../src/portfolio-run-authority.js'
import type {
  PortfolioRunAuthorityRecord,
  PortfolioRunAuthorityState,
} from '../src/portfolio-run-authority.js'
import {
  classifyWorkspacePanelAuthorityDispatch,
  workspacePanelAuthorityDispatchRows,
} from '../src/panel-read-contract.js'
import type { WorkspacePanelAuthorityDispatchFeature } from '../src/panel-read-contract.js'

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


function dispatchFeature(
  name: string,
  patch: Partial<WorkspacePanelAuthorityDispatchFeature> = {},
): WorkspacePanelAuthorityDispatchFeature {
  return {
    name,
    hasSpec: true,
    stage: 'stalled',
    flags: [],
    counts: { total: 1, done: 0, blocked: 0, ready: 0 },
    ...patch,
  }
}

test('the post-grant dispatch readout reuses the existing feature-state facts for its reasons', () => {
  assert.equal(classifyWorkspacePanelAuthorityDispatch(undefined), 'unknown')
  assert.equal(
    classifyWorkspacePanelAuthorityDispatch(dispatchFeature('spec-less', {
      hasSpec: false,
      stage: 'empty',
      counts: { total: 0, done: 0, blocked: 0, ready: 0 },
    })),
    'spec-missing',
  )
  assert.equal(
    classifyWorkspacePanelAuthorityDispatch(dispatchFeature('finished', {
      stage: 'done',
      counts: { total: 2, done: 2, blocked: 0, ready: 0 },
    })),
    'all-done',
  )
  assert.equal(
    classifyWorkspacePanelAuthorityDispatch(dispatchFeature('blocked-one', {
      flags: ['blocked'],
      counts: { total: 1, done: 0, blocked: 1, ready: 0 },
    })),
    'blocked',
  )
  assert.equal(
    classifyWorkspacePanelAuthorityDispatch(dispatchFeature('draft-one', {
      tasks: [{ execution: 'draft' }],
    })),
    'draft',
  )
  assert.equal(
    classifyWorkspacePanelAuthorityDispatch(dispatchFeature('ready-one', {
      stage: 'ready',
      counts: { total: 1, done: 0, blocked: 0, ready: 1 },
    })),
    'ready',
  )
  // The shared schedulability verdict decides first: a reviewed ticket awaiting
  // integration is runnable even though no pending ticket is "ready".
  assert.equal(
    classifyWorkspacePanelAuthorityDispatch(dispatchFeature('review-one', {
      schedulability: { feature: 'review-one', schedulable: true, reason: 'runnable', nextStep: 'none' },
    })),
    'ready',
  )
  // A degraded projection is not mistaken for "no spec".
  assert.equal(
    classifyWorkspacePanelAuthorityDispatch(dispatchFeature('degraded', { degraded: 'could not read the tickets' })),
    'unknown',
  )
})

test('the post-grant dispatch readout expands a scope to one row per pair and never drops a missing pair', () => {
  const workspaces = [
    {
      root: '/ws/one',
      title: 'One',
      features: ['alpha', 'beta', 'finished', 'spec-less'],
      featureStates: [
        dispatchFeature('alpha', {
          stage: 'ready',
          counts: { total: 1, done: 0, blocked: 0, ready: 1 },
          schedulability: { feature: 'alpha', schedulable: true, reason: 'runnable', nextStep: 'none' },
        }),
        dispatchFeature('beta', { tasks: [{ execution: 'draft' }] }),
        dispatchFeature('finished', {
          stage: 'done',
          counts: { total: 1, done: 1, blocked: 0, ready: 0 },
        }),
        dispatchFeature('spec-less', {
          hasSpec: false,
          stage: 'empty',
          counts: { total: 0, done: 0, blocked: 0, ready: 0 },
        }),
      ],
    },
    { root: '/ws/two', title: 'Two', features: [], featureStates: [] },
  ]
  const before = JSON.stringify(workspaces)
  const all = workspacePanelAuthorityDispatchRows({ kind: 'all' }, workspaces)
  assert.deepEqual(all.map(row => [row.workspace, row.feature, row.state, row.reason]), [
    ['/ws/one', 'alpha', 'ready', 'ready'],
    ['/ws/one', 'beta', 'no-ready', 'draft'],
    ['/ws/one', 'finished', 'no-ready', 'all-done'],
    ['/ws/one', 'spec-less', 'no-ready', 'spec-missing'],
  ])
  assert.equal(all[1].draftCount, 1, 'the draft count comes from the same projection')
  assert.equal(all[0].workspaceTitle, 'One')
  assert.equal('counts' in all[3], true, 'the counts are copied from the projection for the copy')

  const selected = workspacePanelAuthorityDispatchRows({
    kind: 'selected',
    items: [
      { workspace: '/ws/one', feature: 'alpha' },
      { workspace: '/ws/gone', feature: 'missing' },
      { workspace: '/ws/one', feature: 'alpha' },
    ],
  }, workspaces)
  assert.deepEqual(selected.map(row => [row.workspace, row.feature, row.state, row.reason]), [
    ['/ws/one', 'alpha', 'ready', 'ready'],
    ['/ws/gone', 'missing', 'unknown', 'unknown'],
  ], 'selected keeps the recorded pair order, reports a vanished pair and de-duplicates pairs')
  assert.equal(JSON.stringify(workspaces), before, 'the readout is pure: it changes no input')
})

test('a feature without any usable projection reads unknown rather than a guessed reason', () => {
  const rows = workspacePanelAuthorityDispatchRows(
    { kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] },
    [{ root: '/ws/one', title: 'One', features: ['alpha'] }],
  )
  assert.deepEqual(rows.map(row => [row.state, row.reason]), [['unknown', 'unknown']])
  const degraded = workspacePanelAuthorityDispatchRows(
    { kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] },
    [{
      root: '/ws/one',
      title: 'One',
      features: ['alpha'],
      featureStates: [dispatchFeature('alpha', { degraded: 'tickets are unreadable' })],
    }],
  )
  assert.equal(degraded[0].reason, 'unknown')
  assert.equal(degraded[0].detail, 'tickets are unreadable')
})


test('archiving drops only the selected pair and keeps every grant fact', () => {
  const record = createPortfolioRunAuthority({
    scope: {
      kind: 'selected',
      items: [
        { workspace: '/ws/one', feature: 'alpha' },
        { workspace: '/ws/one', feature: 'beta' },
        { workspace: '/ws/two', feature: 'alpha' },
      ],
    },
    grantedBy: 'human:owner',
    now: NOW,
  })
  const state = stateWith(record)

  const removed = removePortfolioRunAuthorityScopeItem(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    now: NOW + 5000,
  })
  assert.equal(removed, true)
  assert.deepEqual(state.authority?.scope, {
    kind: 'selected',
    items: [
      { workspace: '/ws/one', feature: 'beta' },
      { workspace: '/ws/two', feature: 'alpha' },
    ],
  })
  assert.equal(state.authority?.id, record.id, 'the grant id is kept')
  assert.equal(state.authority?.grantedBy, record.grantedBy, 'grantedBy is untouched')
  assert.equal(state.authority?.grantedAt, record.grantedAt, 'grantedAt is untouched')
  assert.equal(state.authority?.status, 'active', 'status is untouched')
  assert.equal(state.authority?.updatedAt, new Date(NOW + 5000).toISOString())
  assert.equal(runAuthorityCovers(state.authority, '/ws/one', 'alpha'), false)
  assert.equal(runAuthorityCovers(state.authority, '/ws/one', 'beta'), true)
  assert.equal(
    runAuthorityCovers(state.authority, '/ws/two', 'alpha'),
    true,
    'only the exact (workspace, feature) pair is dropped',
  )
})

test('removing the last selected pair leaves an active empty selected scope that nothing restores', () => {
  const state = stateWith(granted())
  assert.equal(removePortfolioRunAuthorityScopeItem(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    now: NOW + 1,
  }), true)
  assert.deepEqual(state.authority?.scope, { kind: 'selected', items: [] },
    'the selected scope is allowed to become empty')
  assert.equal(state.authority?.status, 'active', 'the last pair does not revoke the record')
  assert.equal(state.authority?.grantedAt, new Date(NOW).toISOString())
  assert.equal(runAuthorityCovers(state.authority, '/ws/one', 'alpha'), false)

  // An unarchive never writes the pair back: the record stays empty until a
  // human grants the pair again. Re-removing it is a no-op that writes nothing.
  const before = structuredClone(state)
  assert.equal(removePortfolioRunAuthorityScopeItem(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    now: NOW + 2,
  }), false)
  assert.deepEqual(state, before, 'an already absent pair is not rewritten')
})

test('the archive consequence never rewrites an all scope or a record outside the pair', () => {
  const allState = stateWith(granted({ kind: 'all' }))
  const allBefore = structuredClone(allState)
  assert.equal(removePortfolioRunAuthorityScopeItem(allState, {
    workspace: '/ws/one',
    feature: 'alpha',
    now: NOW + 1000,
  }), false)
  assert.deepEqual(allState, allBefore,
    'an all scope, grantedBy, grantedAt, updatedAt and status are completely untouched')
  assert.equal(runAuthorityCovers(allState.authority, '/ws/one', 'alpha'), true)

  const selectedState = stateWith(granted())
  const selectedBefore = structuredClone(selectedState)
  assert.equal(removePortfolioRunAuthorityScopeItem(selectedState, {
    workspace: '/ws/one',
    feature: 'gamma',
    now: NOW + 1000,
  }), false)
  assert.deepEqual(selectedState, selectedBefore, 'a pair outside the selected scope changes nothing')

  const missing: PortfolioRunAuthorityState = { version: 1 }
  assert.equal(removePortfolioRunAuthorityScopeItem(missing, {
    workspace: '/ws/one',
    feature: 'alpha',
    now: NOW + 1000,
  }), false)
  assert.deepEqual(missing, { version: 1 }, 'a missing record is not created by the archive consequence')
})
