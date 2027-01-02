/**
 * Run all real DSH Host contract tests (`test/host/*.test.mjs`) using
 * Longest-Job-First (LJF) ordering so the heaviest suites start immediately
 * instead of creating a single-core long tail at the end of an alphabetical run.
 *
 * Concurrency defaults to 50% of available CPU cores (clamped to 3..5) and can
 * be overridden with `TEST_HOST_CONCURRENCY=<n>`.
 */

import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const hostDir = join(root, 'test', 'host')

// Measured slowest suites first so all worker slots stay saturated through the
// run; remaining files fall back to descending file size as a duration proxy.
const PRIORITY_ORDER = [
  'task-verification.test.mjs',
  'portfolio-auto-schedule.test.mjs',
  'progress-notify.test.mjs',
  'task-integration.test.mjs',
  'workspace-run.test.mjs',
  'final-review.test.mjs',
  'waiting-integration-blocking.test.mjs',
  'workspace-read-route.test.mjs',
  'controller-feishu-questions.test.mjs',
  'task-verification-closeout.test.mjs',
  'orchestrator-delegate.test.mjs',
  'portfolio-run-authority.test.mjs',
  'worker.test.mjs',
  'task-state.test.mjs',
  'task-packet.test.mjs',
  'workspace-lifecycle.test.mjs',
  'workspace-entry.test.mjs',
  'planning-wakeup.test.mjs',
]

const priorityRank = new Map(PRIORITY_ORDER.map((name, index) => [name, index]))

const files = readdirSync(hostDir)
  .filter(name => name.endsWith('.test.mjs'))
  .map(name => ({
    name,
    rel: `test/host/${name}`,
    rank: priorityRank.get(name) ?? Number.MAX_SAFE_INTEGER,
    size: statSync(join(hostDir, name)).size,
  }))
  .sort((a, b) => (a.rank - b.rank) || (b.size - a.size) || a.name.localeCompare(b.name))
  .map(entry => entry.rel)

const dshNode = process.env.DSH_NODE_EXECUTABLE
if (!dshNode) {
  console.error('[test:host] DSH_NODE_EXECUTABLE is not set.')
  process.exit(1)
}

const defaultConcurrency = Math.min(5, Math.max(3, Math.floor(availableParallelism() * 0.5)))
const concurrency = process.env.TEST_HOST_CONCURRENCY || String(defaultConcurrency)
const extraArgs = process.argv.slice(2)

console.log(`[test:host] Running ${files.length} host test file(s) with LJF scheduling (concurrency=${concurrency})`)

const result = spawnSync(
  dshNode,
  ['--test', `--test-concurrency=${concurrency}`, ...extraArgs, ...files],
  {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  },
)
process.exit(result.status ?? 1)
