import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { REPAIR_CAUSES, RepairRequestStore, repairRequestStatePath } from '../src/repair-requests.js'
import type { RepairRequestState } from '../src/repair-requests.js'

const SCRIPT = fileURLToPath(new URL('../../scripts/backfill-repair-cause.mjs', import.meta.url))
const NOW = '2026-12-18T00:00:00.000Z'

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

function runBackfill(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

function record(id: string, phenomenon: string, cause?: string): Record<string, unknown> {
  return {
    id,
    workspace: '/ws/one',
    feature: 'alpha',
    task: `alpha/${id}`,
    kind: 'ticket',
    risk: 'routine',
    status: 'open',
    phenomenon,
    evidence: 'evidence',
    suggestion: 'suggestion',
    createdAt: NOW,
    requestedBy: 'controller-session',
    files: ['src/affected.ts'],
    ...(cause === undefined ? {} : { cause }),
  }
}

async function withLedger<T>(
  label: string,
  requests: Record<string, unknown>,
  run: (file: string) => Promise<T>,
): Promise<T> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  process.env.DSH_HOME = home
  const file = repairRequestStatePath()
  await mkdir(join(home, 'data', 'dsh-superagent-workbench'), { recursive: true })
  await writeFile(file, `${JSON.stringify({ version: 1, requests }, null, 2)}\n`, 'utf8')
  try {
    return await run(file)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

function ledgerRecords(): Record<string, unknown> {
  return {
    'env-1': record('env-1', 'The dirty working tree blocked the dispatch.'),
    'def-1': record('def-1', 'The acceptance criteria are ambiguous and the spec contradicts the implementation.'),
    'code-1': record('code-1', 'A test failure exposed a real bug in the implementation.'),
    'unknown-1': record('unknown-1', 'A previous attempt could not finish.'),
    'already-1': record('already-1', 'The dirty working tree blocked the dispatch.', 'other'),
  }
}

test('backfill --dry-run writes nothing and prints the proposals; --apply writes them and yields a distribution', async () => {
  await withLedger('repair-backfill', ledgerRecords(), async (file) => {
    const before = await readFile(file, 'utf8')

    const dryRun = await runBackfill(['--dry-run'])
    assert.equal(dryRun.code, 0, dryRun.stderr)
    assert.match(dryRun.stdout, /dry run/u)
    assert.match(dryRun.stdout, /\[propose\] env-1 -> environment/u)
    assert.match(dryRun.stdout, /\[propose\] def-1 -> definition/u)
    assert.match(dryRun.stdout, /\[propose\] code-1 -> code/u)
    assert.match(dryRun.stdout, /\[keep\]\s+unknown-1 -> \(empty\)/u)
    assert.match(dryRun.stdout, /nothing was written/iu)
    assert.equal(await readFile(file, 'utf8'), before, '--dry-run leaves the ledger byte-identical')

    const defaultMode = await runBackfill([])
    assert.equal(defaultMode.code, 0, defaultMode.stderr)
    assert.match(defaultMode.stdout, /dry run/u, 'no flag defaults to the safe dry run')
    assert.equal(await readFile(file, 'utf8'), before)

    const applied = await runBackfill(['--apply'])
    assert.equal(applied.code, 0, applied.stderr)
    assert.match(applied.stdout, /distribution:/u)
    assert.match(applied.stdout, /environment=1, definition=1, code=1, other=1/u)
    assert.match(applied.stdout, /4 classified, 1 unclassified/u)

    const stored = JSON.parse(await readFile(file, 'utf8')) as RepairRequestState
    assert.equal(stored.requests['env-1']?.cause, 'environment')
    assert.equal(stored.requests['def-1']?.cause, 'definition')
    assert.equal(stored.requests['code-1']?.cause, 'code')
    assert.equal(stored.requests['unknown-1']?.cause, undefined, 'an uncertain match stays empty')
    assert.equal(stored.requests['already-1']?.cause, 'other', 'an existing legal cause is never rewritten')
    assert.deepEqual(stored.requests['env-1']?.files, ['src/affected.ts'], 'backfill changes cause only')

    const aggregation = await new RepairRequestStore().aggregate()
    assert.deepEqual(aggregation, {
      total: 4,
      counts: { environment: 1, definition: 1, code: 1, other: 1 },
    }, 'the applied ledger reads back through the same aggregation read')
    assert.deepEqual(
      (await new RepairRequestStore().byFile('src/affected.ts')).map(request => request.id).sort(),
      ['already-1', 'code-1', 'def-1', 'env-1', 'unknown-1'],
    )
  })
})

test('backfill leaves an illegal stored cause untouched and reports it', async () => {
  await withLedger('repair-backfill-invalid', {
    'bad-1': record('bad-1', 'The dirty working tree blocked the dispatch.', 'hardware'),
  }, async (file) => {
    const result = await runBackfill(['--apply'])
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /invalid/u)
    assert.match(result.stdout, /"hardware" left unchanged/u)
    const stored = JSON.parse(await readFile(file, 'utf8')) as RepairRequestState
    assert.equal(stored.requests['bad-1']?.cause, 'hardware', 'an illegal value is reported, not silently rewritten')
    assert.deepEqual(await new RepairRequestStore().aggregate(), { total: 0, counts: {} })
  })
})

test('backfill rejects an unsupported ledger shape without writing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'repair-backfill-broken-'))
  const file = join(directory, 'repair-requests.json')
  await writeFile(file, '{"version":2,"requests":{}}\n', 'utf8')
  try {
    const result = await runBackfill(['--file', file, '--apply'])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /unsupported version 2/u)
    assert.equal(await readFile(file, 'utf8'), '{"version":2,"requests":{}}\n')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the backfill script keeps the same five-cause vocabulary as the ledger', async () => {
  const source = await readFile(SCRIPT, 'utf8')
  const declaration = /const CAUSES = \[([^\]]*)\]/u.exec(source)
  assert.ok(declaration, 'the script declares its cause list explicitly')
  const scriptCauses = [...declaration[1]!.matchAll(/'([^']+)'/gu)].map(match => match[1])
  assert.deepEqual(scriptCauses, [...REPAIR_CAUSES], 'the script never drifts from the shared legal set')
  assert.match(source, /--dry-run/u)
  assert.match(source, /--apply/u)
})
