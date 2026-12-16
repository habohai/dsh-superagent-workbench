/**
 * Remove stale compiled tests before `tsc -p tsconfig.test.json`.
 *
 * The TypeScript build does not delete outputs for removed source files, so a
 * deleted test could otherwise keep running from `.test-build`.
 */

import { rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
await rm(resolve(root, '.test-build'), { recursive: true, force: true })
