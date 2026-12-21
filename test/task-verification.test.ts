import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  extractVerificationFailures,
  failureSummaryText,
  recordVerificationFailureLog,
  summarizeCommandOutput,
} from '../src/task-verification.js'
import type { VerificationRepoResult } from '../src/task-verification.js'

const NODE_TEST_OUTPUT = [
  '▶ demo suite',
  '  ✔ passes fine (0.1ms)',
  '  ✖ adds numbers (0.2ms)',
  '  ✖ times out waiting for planning wakeup (0.3ms)',
  'ℹ tests 3',
  'ℹ pass 1',
  'ℹ fail 2',
  '',
  '✖ failing tests:',
  '',
  'test at test/host/demo.test.mjs:12:1',
  '✖ adds numbers (0.2ms)',
  '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
  '',
  '  2 !== 3',
  '',
  '      at TestContext.<anonymous> (file:///tmp/demo.test.mjs:12:37)',
  '',
  'test at test/host/demo.test.mjs:20:1',
  '✖ times out waiting for planning wakeup (0.3ms)',
  '  Error: timed out waiting for planning wakeup',
  '      at TestContext.<anonymous> (file:///tmp/demo.test.mjs:20:67)',
  '',
].join('\n')

function failedRepo(overrides: Partial<VerificationRepoResult> = {}): VerificationRepoResult {
  return {
    repo: 'repo-a',
    requirementPath: '/workspace/repo-a',
    status: 'failed',
    command: 'pnpm check',
    timeoutMs: 10_000,
    durationMs: 1_234,
    exitCode: 1,
    summary: 'exit 1 in 1234ms',
    ...overrides,
  }
}

describe('post-integration verification failure evidence', () => {
  test('extracts every failing test with its file:line and first error line', () => {
    const failures = extractVerificationFailures(NODE_TEST_OUTPUT, '')
    assert.deepEqual(failures, [
      {
        testAt: 'test/host/demo.test.mjs:12:1',
        name: 'adds numbers',
        errorLine: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
      },
      {
        testAt: 'test/host/demo.test.mjs:20:1',
        name: 'times out waiting for planning wakeup',
        errorLine: 'Error: timed out waiting for planning wakeup',
      },
    ])
  })

  test('the failure summary leads with test at <file:line>, the test name and its first error line', () => {
    const failures = extractVerificationFailures(NODE_TEST_OUTPUT, '')
    const summary = failureSummaryText(failures)
    assert.match(summary, /^2 failing tests:/)
    assert.match(summary, /test at test\/host\/demo\.test\.mjs:12:1: adds numbers/)
    assert.match(summary, /AssertionError \[ERR_ASSERTION\]: Expected values to be strictly equal:/)
    assert.match(summary, /test at test\/host\/demo\.test\.mjs:20:1: times out waiting for planning wakeup/)
    assert.match(summary, /Error: timed out waiting for planning wakeup/)
    assert.ok(summary.length <= 2_000, 'the failure summary stays inside its 2000-character budget')
    assert.doesNotMatch(summary, /✔/, 'the summary is not just a run of passing checks')
  })

  test('names every failing test even when the error-line budget is smaller', () => {
    const lines = ['✖ failing tests:', '']
    for (let index = 1; index <= 6; index += 1) {
      lines.push(
        `test at test/bulk.test.mjs:${index}:1`,
        `✖ case number ${index} (1ms)`,
        `  AssertionError: failure ${index}`,
        '',
      )
    }
    const failures = extractVerificationFailures(lines.join('\n'), '')
    const summary = failureSummaryText(failures)
    assert.match(summary, /^6 failing tests:/)
    for (let index = 1; index <= 6; index += 1) {
      assert.match(summary, new RegExp(`case number ${index}`), 'every failing test name is listed')
    }
    assert.match(summary, /failure 1/)
    assert.match(summary, /failure 4/)
    assert.doesNotMatch(summary, /failure 5/, 'only the first few failures carry an error line')
  })

  test('writes the full output under .scratch/<feature>/verifications and names its relative path', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'task-verification-log-'))
    const results = [failedRepo()]
    const path = await recordVerificationFailureLog({
      workspace,
      feature: 'demo',
      task: 'demo/01',
      results,
      outputs: new Map([['repo-a', { stdout: NODE_TEST_OUTPUT, stderr: '' }]]),
      now: new Date('2026-12-21T09:30:00.000Z'),
    })
    assert.equal(path, '.scratch/demo/verifications/01-2026-12-21T09-30-00-000Z.log')
    assert.equal(results[0]?.logPath, path, 'the failed repository result carries the path for the record')
    const absolute = join(workspace, path ?? '')
    assert.equal(existsSync(absolute), true)
    const log = await readFile(absolute, 'utf8')
    assert.match(log, /✖ failing tests:/)
    assert.match(log, /test at test\/host\/demo\.test\.mjs:12:1/)
    assert.match(log, /AssertionError \[ERR_ASSERTION\]: Expected values to be strictly equal:/)
    assert.match(log, /Error: timed out waiting for planning wakeup/)
  })

  test('a passing verification writes no log and keeps the old summary shape', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'task-verification-pass-'))
    const results = [failedRepo({ status: 'passed', exitCode: 0 })]
    const path = await recordVerificationFailureLog({
      workspace,
      feature: 'demo',
      task: 'demo/01',
      results,
      outputs: new Map([['repo-a', { stdout: NODE_TEST_OUTPUT, stderr: '' }]]),
    })
    assert.equal(path, undefined)
    assert.equal(results[0]?.logPath, undefined)
    assert.equal(existsSync(join(workspace, '.scratch', 'demo', 'verifications')), false)
    assert.equal(summarizeCommandOutput('all good', ''), 'all good')
  })
})
