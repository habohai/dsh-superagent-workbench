import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import {
  FEATURE_ARCHIVE_ROOT_DIRECTORY,
  FEATURE_ARCHIVE_SUMMARY_NAME,
  FEATURE_SUMMARY_SECTIONS,
  buildFeatureSummary,
  featureArchiveDirectoryPath,
  featureArchiveSessionIds,
  featureArchiveSummaryPath,
  featureArchivedIssuesPath,
  featureArchivedSpecPath,
  hasArchivedFeatureContent,
  isFeatureArchiveDirectoryName,
  isFeatureArchived,
  latestLegacyOrchestrator,
  legacyOrchestratorHistory,
  moveFeatureContentToArchive,
  readFeatureArchiveMarker,
  restoreFeatureContentFromArchive,
  sessionDescendantIds,
  writeFeatureArchiveMarker,
} from '../src/feature-archive.js'
import type { FeatureSummaryTaskFact } from '../src/feature-archive.js'
import { createMemoryConversationDirectory } from '../src/conversation-directory.js'
import { NotificationStore, subscribe } from '../src/notification-store.js'
import { createNotifyOperations } from '../src/notify-operations.js'
import { clearArchivedFeatureNotifications } from '../src/workspace-operations.js'

const SPEC = `# demo

**Goal:** Make the one-page archive summary complete.

## Implementation Decisions

- Cold-store the spec and tickets under one archive directory.
- Keep the marker in the live directory so every reader keeps working.

## Open questions

- None.

## Key outputs

Commit abcdef1 and PR #42 landed.
`

const TASKS: FeatureSummaryTaskFact[] = [
  {
    id: 'demo/01',
    execution: 'done',
    executionEntries: [
      { status: 'done', reference: 'commit abcdef1' },
      { status: 'done', reference: 'commit abcdef1' },
    ],
  },
  {
    id: 'demo/02',
    execution: 'done',
    executionEntries: [{ status: 'done', reference: 'PR #42' }],
  },
]

/** Split SUMMARY.md into its `## ` sections. */
function sections(markdown: string): Map<string, string> {
  const result = new Map<string, string>()
  const parts = markdown.split(/^## /gmu)
  for (const part of parts.slice(1)) {
    const newline = part.indexOf('\n')
    const heading = newline === -1 ? part.trim() : part.slice(0, newline).trim()
    result.set(heading, newline === -1 ? '' : part.slice(newline + 1).trim())
  }
  return result
}

test('the archive root is a reserved scratch directory, never a feature', () => {
  assert.equal(FEATURE_ARCHIVE_ROOT_DIRECTORY, 'archive')
  assert.equal(isFeatureArchiveDirectoryName('archive'), true)
  assert.equal(isFeatureArchiveDirectoryName('demo'), false)
  assert.equal(isFeatureArchiveDirectoryName('archive-old'), false)
})

test('SUMMARY.md carries the five required non-empty sections', () => {
  const summary = buildFeatureSummary({
    feature: 'demo',
    archivedAt: '2026-12-22T13:30:00.000Z',
    spec: SPEC,
    tasks: TASKS,
    statistics: { reviewCycles: 2 },
  })
  assert.deepEqual([...FEATURE_SUMMARY_SECTIONS], ['目标', '最终决策', '关键产出', '遗留', '统计'])
  const parsed = sections(summary)
  for (const heading of FEATURE_SUMMARY_SECTIONS) {
    const body = parsed.get(heading)
    assert.equal(typeof body, 'string', `SUMMARY.md has the ${heading} section`)
    assert.notEqual(body?.trim(), '', `the ${heading} section is non-empty`)
  }
  assert.match(summary, /# 归档总结：demo/u)
  assert.match(summary, /Make the one-page archive summary complete\./u)
  assert.match(parsed.get('最终决策') ?? '', /2026-12-22 — Cold-store the spec/u,
    'decisions carry the archive date')
  assert.match(parsed.get('关键产出') ?? '', /commit abcdef1 \(demo\/01\)/u)
  assert.match(parsed.get('关键产出') ?? '', /PR #42 \(demo\/02\)/u)
  assert.match(parsed.get('统计') ?? '', /Tickets: 2 total, 2 done, 0 blocked, 0 ready/u)
  assert.match(parsed.get('统计') ?? '', /Review cycles: 2/u)
  assert.match(parsed.get('统计') ?? '', /Rework entries: 1/u)
})

test('a minimal spec still renders all five sections without empty bodies', () => {
  const summary = buildFeatureSummary({
    feature: 'minimal',
    archivedAt: '2026-12-22T00:00:00.000Z',
    spec: '# minimal\n',
    tasks: [{ id: 'minimal/01', execution: 'done' }],
  })
  const parsed = sections(summary)
  for (const heading of FEATURE_SUMMARY_SECTIONS) {
    assert.notEqual((parsed.get(heading) ?? '').trim(), '', `${heading} is non-empty`)
  }
  assert.equal(parsed.get('目标'), 'Feature minimal.')
  assert.match(parsed.get('最终决策') ?? '', /No explicit decision section/u)
  assert.match(parsed.get('关键产出') ?? '', /No merged commit or PR/u)
  assert.match(parsed.get('遗留') ?? '', /No unfinished ticket remains/u)
  assert.match(parsed.get('统计') ?? '', /Tickets: 1 total, 1 done/u)
})

test('an unfinished ticket is listed as a leftover, never silently dropped', () => {
  const summary = buildFeatureSummary({
    feature: 'demo',
    archivedAt: '2026-12-22T00:00:00.000Z',
    spec: '# demo\n',
    tasks: [
      { id: 'demo/01', execution: 'done' },
      { id: 'demo/02', execution: 'blocked' },
    ],
  })
  assert.match(summary, /Ticket demo\/02 is still blocked\./u)
})

test('the move keeps the exact bytes and leaves no ticket file in the live directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-archive-move-'))
  const live = join(root, '.scratch', 'demo')
  await mkdir(join(live, 'issues'), { recursive: true })
  const spec = '# demo\n\n**Goal:** Keep every byte.\n'
  await writeFile(join(live, 'spec.md'), spec, 'utf8')
  const ticket = '# 01: task\n\n**Execution:** done\n'
  await writeFile(join(live, 'issues', '01-task.md'), ticket, 'utf8')

  const moved = await moveFeatureContentToArchive(root, 'demo')
  assert.deepEqual(moved, { spec: true, issues: true })
  await assert.rejects(() => stat(join(live, 'spec.md')))
  await assert.rejects(() => stat(join(live, 'issues')))
  assert.equal(await readFile(featureArchivedSpecPath(root, 'demo'), 'utf8'), spec)
  assert.equal(
    await readFile(join(featureArchivedIssuesPath(root, 'demo'), '01-task.md'), 'utf8'),
    ticket,
  )
  assert.equal(await hasArchivedFeatureContent(root, 'demo'), true)

  await writeFile(featureArchiveSummaryPath(root, 'demo'), '# summary\n', 'utf8')
  await writeFeatureArchiveMarker(root, 'demo', { archivedBy: 'planning-session' })
  assert.equal(await isFeatureArchived(root, 'demo'), true)

  const restored = await restoreFeatureContentFromArchive(root, 'demo')
  assert.deepEqual(restored, { spec: true, issues: true, summary: true })
  assert.equal(await readFile(join(live, 'spec.md'), 'utf8'), spec)
  assert.equal(await readFile(join(live, 'issues', '01-task.md'), 'utf8'), ticket)
  assert.equal(await hasArchivedFeatureContent(root, 'demo'), false)
  const archiveDirectory = featureArchiveDirectoryPath(root, 'demo')
  await assert.rejects(() => stat(archiveDirectory), 'the empty archive directory is removed')
})

test('the archive path helpers stay under .scratch/archive/<feature>/', () => {
  assert.equal(featureArchiveDirectoryPath('/w', 'demo'), join('/w', '.scratch', 'archive', 'demo'))
  assert.equal(featureArchiveSummaryPath('/w', 'demo'), join('/w', '.scratch', 'archive', 'demo', FEATURE_ARCHIVE_SUMMARY_NAME))
  assert.equal(featureArchivedSpecPath('/w', 'demo'), join('/w', '.scratch', 'archive', 'demo', 'spec.md'))
  assert.equal(featureArchivedIssuesPath('/w', 'demo'), join('/w', '.scratch', 'archive', 'demo', 'issues'))
})

test('a legacy marker without a cold copy still reports archived', async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-archive-legacy-'))
  await mkdir(join(root, '.scratch', 'legacy'), { recursive: true })
  await writeFeatureArchiveMarker(root, 'legacy', { archivedBy: 'planning-session' })
  assert.equal(await isFeatureArchived(root, 'legacy'), true)
  assert.equal(await hasArchivedFeatureContent(root, 'legacy'), false)
  const entries = await readdir(join(root, '.scratch'))
  assert.deepEqual(entries, ['legacy'])
  assert.equal(Buffer.from(await readFile(join(root, '.scratch', 'legacy', '.archive.json'))).length > 0, true)
})

test('featureArchiveSessionIds keeps the orchestrator first and de-duplicates Worker references', () => {
  assert.deepEqual(
    featureArchiveSessionIds({
      orchestratorId: ' orch-1 ',
      workerIds: ['worker-1', 'none', '', 'orch-1', 'worker-2', undefined],
      descendantIds: ['worker-2', 'worker-3'],
    }),
    ['orch-1', 'worker-1', 'worker-2', 'worker-3'],
  )
  assert.deepEqual(
    featureArchiveSessionIds({ workerIds: ['none', ' NONE ', undefined, '  '] }),
    [],
    'the none placeholder never becomes a Session id',
  )
  assert.deepEqual(featureArchiveSessionIds({}), [])
})

test('the archive marker round-trips the recorded Session ids and ignores non-strings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-archive-session-marker-'))
  await mkdir(join(root, '.scratch', 'demo'), { recursive: true })
  await writeFeatureArchiveMarker(root, 'demo', {
    archivedBy: 'planning-session',
    sessionIds: ['orch-1', 'worker-1'],
  })
  const read = await readFeatureArchiveMarker(root, 'demo')
  assert.deepEqual(read?.sessionIds, ['orch-1', 'worker-1'])

  const markerPath = join(root, '.scratch', 'demo', '.archive.json')
  const raw = JSON.parse(await readFile(markerPath, 'utf8')) as Record<string, unknown>
  raw.sessionIds = ['orch-1', '', 7, null, 'worker-1']
  await writeFile(markerPath, JSON.stringify(raw), 'utf8')
  assert.deepEqual((await readFeatureArchiveMarker(root, 'demo'))?.sessionIds, ['orch-1', 'worker-1'],
    'blank and non-string entries are dropped from a hand-written marker')
})


test('the legacy orchestrator history picks the most recently used orchestrator Session', () => {
  const facts = [
    { id: 'grant-old', orchestrator: 'orch-old', issuedAt: '2026-12-17T00:00:00.000Z' },
    { id: 'grant-new-first', orchestrator: 'orch-new', issuedAt: '2026-12-18T00:00:00.000Z' },
    { id: 'grant-new-last', orchestrator: 'orch-new', issuedAt: '2026-12-20T00:00:00.000Z' },
    { id: 'grant-no-orchestrator', issuedAt: '2026-12-21T00:00:00.000Z' },
    { id: 'grant-blank-orchestrator', orchestrator: '  ', issuedAt: '2026-12-22T00:00:00.000Z' },
    { id: 'grant-placeholder', orchestrator: 'none', issuedAt: '2026-12-22T00:00:00.000Z' },
  ]
  const history = legacyOrchestratorHistory(facts)
  assert.deepEqual(history.map(entry => entry.sessionId), ['orch-new', 'orch-old'],
    'one entry per distinct orchestrator Session, most recently used first')
  assert.equal(history[0].lastGrantId, 'grant-new-last')
  assert.equal(history[0].firstGrantId, 'grant-new-first')
  assert.equal(history[0].firstIssuedAt, '2026-12-18T00:00:00.000Z')
  assert.equal(history[0].lastIssuedAt, '2026-12-20T00:00:00.000Z')
  assert.equal(latestLegacyOrchestrator(facts)?.sessionId, 'orch-new')
  assert.equal(latestLegacyOrchestrator([]), undefined)
  assert.equal(latestLegacyOrchestrator([{ orchestrator: 'none' }, {}]), undefined)
  assert.deepEqual(
    legacyOrchestratorHistory([{ orchestrator: 'orch-no-time' }]).map(entry => entry.sessionId),
    ['orch-no-time'],
    'a grant without an issue time still names an orchestrator',
  )
})

test('legacy orchestrator history breaks a same-time tie deterministically', () => {
  const facts = [
    { id: 'b', orchestrator: 'orch-b', issuedAt: '2026-12-18T00:00:00.000Z' },
    { id: 'a', orchestrator: 'orch-a', issuedAt: '2026-12-18T00:00:00.000Z' },
  ]
  assert.deepEqual(legacyOrchestratorHistory(facts).map(entry => entry.sessionId), ['orch-a', 'orch-b'])
  assert.deepEqual(
    legacyOrchestratorHistory(facts).map(entry => entry.sessionId),
    legacyOrchestratorHistory([...facts].reverse()).map(entry => entry.sessionId),
    'fact order never changes the choice',
  )
})

test('sessionDescendantIds walks the parent chain transitively and excludes roots and unrelated Sessions', () => {
  const links = [
    { sessionId: 'controller' },
    { sessionId: 'orch-old', parentSessionId: 'controller' },
    { sessionId: 'worker-1', parentSessionId: 'orch-old' },
    { sessionId: 'worker-1-child', parentSessionId: 'worker-1' },
    { sessionId: 'worker-2', parentSessionId: 'orch-old' },
    { sessionId: 'orch-new', parentSessionId: 'controller' },
    { sessionId: 'worker-new', parentSessionId: 'orch-new' },
    { sessionId: 'other', parentSessionId: 'other-orch' },
  ]
  assert.deepEqual(sessionDescendantIds(links, ['orch-old']), ['worker-1', 'worker-2', 'worker-1-child'])
  assert.deepEqual(sessionDescendantIds(links, ['orch-old', 'orch-new']), ['worker-1', 'worker-2', 'worker-new', 'worker-1-child'])
  assert.deepEqual(sessionDescendantIds(links, []), [])
  assert.deepEqual(sessionDescendantIds([], ['orch-old']), [])
  assert.equal(sessionDescendantIds(links, ['orch-old']).includes('other'), false,
    'an unrelated feature Session is never a descendant')
})

test('sessionDescendantIds cannot loop on a cyclic parent chain', () => {
  const links = [
    { sessionId: 'a', parentSessionId: 'b' },
    { sessionId: 'b', parentSessionId: 'a' },
  ]
  assert.deepEqual(sessionDescendantIds(links, ['a']), ['b'])
})

test('the shared archive cleanup closes just the archived (workspace, feature) notifications and reports the counts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-archive-notifications-'))
  try {
    const workspace = join(root, 'workspace')
    const store = new NotificationStore(join(root, 'notifications.json'))
    const now = '2026-12-24T00:00:00.000Z'
    await store.run((state) => {
      subscribe(state, { chatId: 'oc_one', threadId: 'om_one', workspace, feature: 'demo', by: 'human', at: now })
      subscribe(state, { chatId: 'oc_two', workspace, feature: 'demo', by: 'human', at: now })
      subscribe(state, { chatId: 'oc_one', workspace, feature: 'other', by: 'human', at: now })
      subscribe(state, { chatId: 'oc_one', workspace: '/workspace/elsewhere', feature: 'demo', by: 'human', at: now })
      state.pending.push({
        chatId: 'oc_one',
        workspace,
        feature: 'demo',
        eventKind: 'run.completed',
        stateVersion: 'version-1',
        createdAt: now,
        dueAt: now,
      }, {
        chatId: 'oc_one',
        workspace,
        feature: 'other',
        eventKind: 'run.completed',
        stateVersion: 'version-1',
        createdAt: now,
        dueAt: now,
      })
    })
    const operations = createNotifyOperations({
      store,
      directory: createMemoryConversationDirectory([]),
      language: 'en',
      now: () => Date.parse(now),
    })

    assert.equal(await clearArchivedFeatureNotifications(undefined, workspace, 'demo'), undefined,
      'a Host without the notification runtime is a no-op')
    const cleared = await clearArchivedFeatureNotifications(operations, workspace, 'demo')
    assert.deepEqual(cleared, { removedSubscriptions: 2, removedPending: 1 })

    const state = await store.read()
    assert.deepEqual(
      state.subscriptions.map(subscription => `${subscription.workspace}/${subscription.feature}/${subscription.chatId}`).sort(),
      [`${workspace}/other/oc_one`, '/workspace/elsewhere/demo/oc_one'].sort(),
    )
    assert.deepEqual(
      state.pending.map(entry => `${entry.workspace}/${entry.feature}`),
      [`${workspace}/other`],
    )
    assert.equal(await clearArchivedFeatureNotifications(operations, workspace, 'demo'), undefined,
      'nothing left to remove omits the result field')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
