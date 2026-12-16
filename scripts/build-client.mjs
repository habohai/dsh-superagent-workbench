/**
 * Build the browser half of the bundle.
 *
 * The client module system accepts one artifact format: a lazy factory
 * registered through `window.__ModuleLoader__.load({ id, factory })`, where
 * `id` is the package name. esbuild bundles the TSX entry to CommonJS and the
 * React modules stay external because the host module table provides them.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))

const result = await build({
  entryPoints: [resolve(root, 'src/client/index.tsx')],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2020',
  jsx: 'automatic',
  write: false,
  logLevel: 'warning',
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client'],
})

const code = result.outputFiles[0].text
const wrapped = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(pkg.name)},
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
${code}
    return module.exports;
  },
});
`

await mkdir(resolve(root, 'lib'), { recursive: true })
await writeFile(resolve(root, 'lib/client.js'), wrapped, 'utf8')
console.log(`[build-client] wrote lib/client.js (${wrapped.length} bytes)`)
