import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { openRealHost } from './helpers/host.mjs'

// Capture the ambient user home before any Host helper points DSH_HOME at a
// temporary directory. This is the real data directory a developer would see.
const ambientDshHome = resolveDshHome()
const ambientFailureFile = join(
  ambientDshHome,
  'data',
  'dsh-superagent-workbench',
  'orchestrator-failures.json',
)

async function readOrMissing(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

test('a real Host test never writes an orchestrator-failure record into the ambient user data directory', async () => {
  const ambientBefore = await readOrMissing(ambientFailureFile)
  const host = await openRealHost()
  let orchestrator
  let failure
  try {
    const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
    await host.ctx.plugin(pluginModule, pluginModule.Config({}))
    orchestrator = await import(pathToFileURL(join(host.workspace, 'lib', 'orchestrator.js')).href)

    assert.equal(
      orchestrator.orchestratorFailureStatePath(),
      join(host.home, 'data', 'dsh-superagent-workbench', 'orchestrator-failures.json'),
      'the real Host writes orchestrator failures under its temporary DSH_HOME',
    )

    failure = {
      workspace: join(host.home, 'orch-failure-clear-late', 'workspace'),
      feature: 'demo',
      kind: 'model-error',
      message: 'A late orchestrator terminal observer still persists after the Host closes.',
      at: new Date().toISOString(),
    }
    await orchestrator.recordOrchestratorFailure(failure)
    assert.equal(
      await readOrMissing(ambientFailureFile),
      ambientBefore,
      'a record written while the Host is open never reaches the ambient user data file',
    )
  } finally {
    await host.close()
  }

  // Host work is fire-and-forget: the orchestrator terminal observer (and
  // other plugin writes) can settle after close(). Record one of those late
  // writes now: it must still land in a test directory, never in ~/.dsh.
  await orchestrator.recordOrchestratorFailure({
    ...failure,
    message: 'A late orchestrator terminal observer persisted after the Host closed.',
    at: new Date().toISOString(),
  })

  assert.notEqual(
    orchestrator.orchestratorFailureStatePath(),
    ambientFailureFile,
    'closing a Host leaves DSH_HOME isolated from the ambient user data directory',
  )
  assert.equal(
    await readOrMissing(ambientFailureFile),
    ambientBefore,
    'a late record after the Host closes never reaches the ambient user data file',
  )

  const isolated = JSON.parse(await readFile(orchestrator.orchestratorFailureStatePath(), 'utf8'))
  const rows = Object.values(isolated.failures)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].feature, 'demo')
  assert.equal(rows[0].kind, 'model-error')
  assert.match(rows[0].workspace, /\.host-test-[^/]+\/orch-failure-clear-late\/workspace$/u)
})
