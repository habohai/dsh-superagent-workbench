/**
 * Prune stale compiled outputs in `.test-build` whose source `.ts`/`.tsx`
 * files no longer exist, while preserving valid outputs so incremental
 * `tsc -p tsconfig.test.json` stays fast.
 */

import { existsSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(root, '.test-build')

async function pruneStaleOutputs(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      await pruneStaleOutputs(fullPath)
      continue
    }
    if (!entry.name.endsWith('.js')) continue
    const relNoExt = relative(outDir, fullPath).slice(0, -3)
    const hasTs = existsSync(join(root, `${relNoExt}.ts`))
    const hasTsx = existsSync(join(root, `${relNoExt}.tsx`))
    if (!hasTs && !hasTsx) {
      await rm(fullPath, { force: true })
      await rm(`${fullPath}.map`, { force: true })
    }
  }
}

await pruneStaleOutputs(outDir)
