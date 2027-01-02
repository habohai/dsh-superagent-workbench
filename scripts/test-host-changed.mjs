/**
 * Run only the `test/host/*.test.mjs` files matching the changed source or
 * host-test files in the working tree (or against `dev` / `HEAD` when clean).
 *
 * Pass explicit patterns/paths as CLI args to filter manually, e.g.:
 *   pnpm test:host:changed role-tool-visibility
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const hostDir = join(root, 'test', 'host')
const allHostTests = readdirSync(hostDir)
  .filter(name => name.endsWith('.test.mjs'))
  .sort()

function gitChangedFiles() {
  const collect = (args) => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
    } catch {
      return []
    }
  }
  const working = new Set([
    ...collect(['diff', '--name-only']),
    ...collect(['diff', '--cached', '--name-only']),
    ...collect(['ls-files', '--others', '--exclude-standard']),
  ])
  if (working.size > 0) return [...working]
  const vsDev = collect(['diff', '--name-only', 'dev...HEAD'])
  if (vsDev.length > 0) return vsDev
  return collect(['diff', '--name-only', 'HEAD~1...HEAD'])
}

const manualFilters = process.argv.slice(2).map(arg => arg.trim()).filter(Boolean)
let selected = new Set()

if (manualFilters.length > 0) {
  for (const name of allHostTests) {
    if (manualFilters.some(filter => name.includes(filter) || `test/host/${name}`.includes(filter))) {
      selected.add(`test/host/${name}`)
    }
  }
} else {
  const changed = gitChangedFiles()
  const stems = new Set()
  for (const file of changed) {
    if (file.startsWith('test/host/') && file.endsWith('.test.mjs')) {
      if (existsSync(join(root, file))) selected.add(file)
      continue
    }
    if (file.startsWith('test/host/helpers/')) {
      // Helper touch: run a compact core smoke set unless specific host tests also changed.
      stems.add('role-tool-visibility')
      stems.add('orchestrator-scope')
      stems.add('time-display')
      continue
    }
    if (file.startsWith('src/') || file.startsWith('test/')) {
      const base = basename(file)
        .replace(/\.test\.(ts|tsx|mjs)$/u, '')
        .replace(/\.(ts|tsx|mjs)$/u, '')
        .replace(/-(operations|tools|contract|store|route|ledger)$/u, '')
      if (base && base !== 'index' && base !== 'types') stems.add(base)
    }
  }
  for (const name of allHostTests) {
    const testBase = name.replace(/\.test\.mjs$/u, '')
    for (const stem of stems) {
      if (testBase === stem || testBase.startsWith(`${stem}-`) || stem.startsWith(`${testBase}-`)) {
        selected.add(`test/host/${name}`)
      }
    }
  }
}

const files = [...selected].sort()
if (files.length === 0) {
  console.log('[test:host:changed] No matching test/host/*.test.mjs files for current changes (skipping host run).')
  process.exit(0)
}

const dshNode = process.env.DSH_NODE_EXECUTABLE
if (!dshNode) {
  console.error('[test:host:changed] DSH_NODE_EXECUTABLE is not set.')
  process.exit(1)
}

const defaultConcurrency = Math.min(5, Math.max(3, Math.floor(availableParallelism() * 0.5)))
const concurrency = process.env.TEST_HOST_CONCURRENCY || String(defaultConcurrency)
console.log(`[test:host:changed] Running ${files.length} host test file(s) (concurrency=${concurrency}):\n  ${files.join('\n  ')}`)

const result = spawnSync(
  dshNode,
  ['--test', `--test-concurrency=${concurrency}`, ...files],
  {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  },
)
process.exit(result.status ?? 1)
