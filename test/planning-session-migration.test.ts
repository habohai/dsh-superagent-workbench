import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { migratePlanningSessionKeys } from '../src/planning-session-migration.js'

const DATA_DIR = 'dsh-superagent-workbench'

test('migratePlanningSessionKeys renames mainSessionId in workspaces.json and runs.json, prefers existing planningSessionId, and is idempotent', async () => {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'planning-session-migration-unit-'))
  process.env.DSH_HOME = home
  try {
    // Missing files are a clean no-op.
    assert.deepEqual(await migratePlanningSessionKeys(), { workspaces: 0, runs: 0 })

    const dataDir = join(home, 'data', DATA_DIR)
    await mkdir(dataDir, { recursive: true })
    const workspaces = {
      '/ws/0': { root: '/ws/0', title: 'ws-0', mainSessionId: 'legacy-main-0' },
      '/ws/1': { root: '/ws/1', title: 'ws-1', mainSessionId: 'legacy-main-1', planningSessionId: 'new-main-1' },
      '/ws/2': { root: '/ws/2', title: 'ws-2', planningSessionId: 'already-migrated-2' },
    }
    const runs = {
      '/ws/0\u0000demo': { workspace: '/ws/0', feature: 'demo', mainSessionId: 'legacy-main-0', status: 'completed' },
      '/ws/1\u0000demo': {
        workspace: '/ws/1',
        feature: 'demo',
        mainSessionId: 'legacy-main-1',
        planningSessionId: 'new-main-1',
        status: 'completed',
      },
    }
    await writeFile(join(dataDir, 'workspaces.json'), `${JSON.stringify({ version: 1, workspaces }, null, 2)}\n`)
    await writeFile(join(dataDir, 'runs.json'), `${JSON.stringify({ version: 1, sessions: {}, runs, leases: {} }, null, 2)}\n`)

    const first = await migratePlanningSessionKeys()
    assert.deepEqual(first, { workspaces: 2, runs: 2 })

    const migratedWorkspaces = JSON.parse(await readFile(join(dataDir, 'workspaces.json'), 'utf8')).workspaces
    assert.equal(migratedWorkspaces['/ws/0'].planningSessionId, 'legacy-main-0')
    assert.equal('mainSessionId' in migratedWorkspaces['/ws/0'], false)
    assert.equal(migratedWorkspaces['/ws/1'].planningSessionId, 'new-main-1', 'existing planningSessionId wins')
    assert.equal('mainSessionId' in migratedWorkspaces['/ws/1'], false)
    assert.equal(migratedWorkspaces['/ws/2'].planningSessionId, 'already-migrated-2')

    const migratedRuns = JSON.parse(await readFile(join(dataDir, 'runs.json'), 'utf8')).runs
    assert.equal(migratedRuns['/ws/0\u0000demo'].planningSessionId, 'legacy-main-0')
    assert.equal('mainSessionId' in migratedRuns['/ws/0\u0000demo'], false)
    assert.equal(migratedRuns['/ws/1\u0000demo'].planningSessionId, 'new-main-1')
    assert.equal('mainSessionId' in migratedRuns['/ws/1\u0000demo'], false)

    const snapshot = await readFile(join(dataDir, 'workspaces.json'), 'utf8')
    const second = await migratePlanningSessionKeys()
    assert.deepEqual(second, { workspaces: 0, runs: 0 })
    assert.equal(await readFile(join(dataDir, 'workspaces.json'), 'utf8'), snapshot)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})
