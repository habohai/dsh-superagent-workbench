import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  DIRTY_WORKTREE_AFTER_VERIFICATION,
  VERIFICATION_COMMAND_FIX_HINT_EN,
  VERIFICATION_COMMAND_FIX_HINT_ZH,
  extractVerificationFailures,
  failureSummaryText,
  invalidVerificationConfigResults,
  previousDirtyWorktreeVerdict,
  recordVerificationFailureLog,
  summarizeCommandOutput,
  verificationCommandFixHint,
  verificationFailureFacts,
  verificationGateResult,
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

  test('a failed gate names the command, exit code and log path plus the bilingual command-fix hint', () => {
    const result = failedRepo({
      logPath: '.scratch/demo/verifications/01-2026-12-21T09-30-00-000Z.log',
    })
    assert.equal(
      verificationFailureFacts(result),
      'command "pnpm check"; exit code: 1; full output: '
        + '.scratch/demo/verifications/01-2026-12-21T09-30-00-000Z.log',
    )
    const gate = verificationGateResult([result])
    assert.equal(gate.outcome, 'failed')
    assert.equal(gate.unresolved.length, 1)
    assert.match(gate.unresolved[0] ?? '', /command "pnpm check"/)
    assert.match(gate.unresolved[0] ?? '', /exit code: 1/)
    assert.match(gate.unresolved[0] ?? '', /full output: \.scratch\/demo\/verifications\/01-2026-12-21T09-30-00-000Z\.log/)
    // The stopMessage / summary derived from gate.message carries the same facts.
    assert.match(gate.message, /command "pnpm check"/)
    assert.match(gate.message, /exit code: 1/)
    assert.match(gate.message, /full output: \.scratch\/demo\/verifications\//)
    // Both languages of the readable fix path: DL proposes a new command +
    // evidence, a human confirms, change verify-config and re-run, never auto.
    assert.match(gate.message, /命令错，不是代码错/)
    assert.match(gate.message, /新命令 \+ 证据/)
    assert.match(gate.message, /人确认/)
    assert.match(gate.message, /set-verify-config/)
    assert.match(gate.message, /验证重跑路径/)
    assert.match(gate.message, /不会自动改配置/)
    assert.match(gate.message, /a command problem, not a code failure/)
    assert.match(gate.message, /proposes a new command \+ evidence/)
    assert.match(gate.message, /a human confirms/)
    assert.match(gate.message, /existing verification re-run path/)
    assert.match(gate.message, /never changed automatically/)
    assert.equal(gate.message.includes(VERIFICATION_COMMAND_FIX_HINT_ZH), true)
    assert.equal(gate.message.includes(VERIFICATION_COMMAND_FIX_HINT_EN), true)
    assert.equal(gate.message.includes(verificationCommandFixHint()), true)
    // The ticket Verification evidence list carries the facts and the hint too.
    const evidence = gate.verification.join('\n')
    assert.match(evidence, /command "pnpm check"/)
    assert.match(evidence, /exit code: 1/)
    assert.match(evidence, /full output: \.scratch\/demo\/verifications\//)
    assert.match(evidence, /命令错，不是代码错/)
    assert.match(evidence, /never changed automatically/)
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

describe('dirty-worktree verification verdicts', () => {
  /** One recorded verdict summary in the shape the gate writes. */
  function verdictSummary(prefix: string, rerunFacts: string): string {
    return `${prefix}: ${DIRTY_WORKTREE_AFTER_VERIFICATION} (exitCode: 0); changed files: ?? verify-dirty.txt${rerunFacts}`
  }

  test('a blocked verdict whose command exited 0 on a dirty worktree spends the one re-run', () => {
    const entries = [{
      execution: 2,
      status: 'blocked',
      reference: 'verification:01-first',
      summary: verdictSummary('Post-integration verification superseded for Task 01-first', '; not a code failure'),
    }]
    assert.equal(previousDirtyWorktreeVerdict('01-first', entries), true)
  })

  test('a HEAD move, a genuine failure, a pass and another ticket never spend it', () => {
    const headMove = {
      execution: 2,
      status: 'blocked',
      reference: 'verification:01-first',
      summary: 'Post-integration verification superseded for Task 01-first: HEAD moved while verification ran',
    }
    const genuineFailure = {
      execution: 2,
      status: 'blocked',
      reference: 'verification:01-first',
      summary: `Post-integration verification failed for Task 01-first: exit 1 in 10ms; ${DIRTY_WORKTREE_AFTER_VERIFICATION}: ?? x.txt`,
    }
    const passed = {
      execution: 2,
      status: 'done',
      reference: 'verification:01-first',
      summary: 'Post-integration verification passed',
    }
    const otherTicket = {
      execution: 3,
      status: 'blocked',
      reference: 'verification:02-second',
      summary: verdictSummary('Post-integration verification superseded for Task 02-second', ''),
    }
    assert.equal(previousDirtyWorktreeVerdict('01-first', []), false)
    assert.equal(previousDirtyWorktreeVerdict('01-first', [headMove]), false)
    assert.equal(previousDirtyWorktreeVerdict('01-first', [genuineFailure]), false,
      'a non-zero exit is never re-readable as the re-runnable dirty case')
    assert.equal(previousDirtyWorktreeVerdict('01-first', [passed]), false)
    assert.equal(previousDirtyWorktreeVerdict('01-first', [otherTicket]), false)
  })

  test('the highest-numbered verification entry decides, and the evidence text counts too', () => {
    const superseded = {
      execution: 2,
      status: 'blocked',
      reference: 'verification:01-first',
      summary: verdictSummary('Post-integration verification superseded for Task 01-first', ''),
    }
    const passedAfter = {
      execution: 4,
      status: 'done',
      reference: 'verification:01-first',
      summary: 'Post-integration verification passed',
    }
    assert.equal(previousDirtyWorktreeVerdict('01-first', [superseded, passedAfter]), false,
      'a later pass resets the dirty verdict')
    assert.equal(previousDirtyWorktreeVerdict('01-first', [
      { ...superseded, execution: 5 },
      passedAfter,
    ]), true, 'the entry number, not the array position, wins')

    const evidenceOnly = {
      execution: 5,
      status: 'blocked',
      reference: 'verification:01-first',
      summary: 'Post-integration verification superseded for Task 01-first',
      verification: [verdictSummary('Post-integration verification for repository "repo-a" is superseded', '')],
    }
    assert.equal(previousDirtyWorktreeVerdict('01-first', [evidenceOnly]), true,
      'the persisted evidence lines carry the same facts as the summary')
  })

  test('the dirty supersede aggregates to superseded and the two-strike fallback to failed', () => {
    const superseded = verificationGateResult([failedRepo({
      status: 'superseded',
      exitCode: 0,
      supersedeReason: 'dirty-worktree',
      dirtyPaths: ['?? verify-dirty.txt'],
      summary: verdictSummary('superseded for repository "repo-a"', ''),
    })])
    assert.equal(superseded.outcome, 'superseded')
    assert.deepEqual(superseded.unresolved, [], 'a dirty supersede is not an unresolved failure')

    const fallback = verificationGateResult([failedRepo({
      status: 'failed',
      exitCode: 0,
      dirtyPaths: ['?? verify-dirty.txt'],
      summary: verdictSummary('failed for repository "repo-a"', '; the automatic re-run also found the worktree dirty'),
    })])
    assert.equal(fallback.outcome, 'failed')
    assert.equal(fallback.unresolved.length, 1)
  })
})


describe('verified commit evidence', () => {
  const commit = 'a'.repeat(40)
  const other = 'b'.repeat(40)

  test('the gate carries the verifiedCommit and the evidence names the verified commit', () => {
    const gate = verificationGateResult([
      failedRepo({ status: 'passed', exitCode: 0, verifiedCommit: commit }),
    ])
    assert.equal(gate.verifiedCommit, commit)
    assert.deepEqual(gate.verifiedCommits, { 'repo-a': commit })
    assert.match(gate.verification[0] ?? '', new RegExp(`verified commit ${commit}`))
  })

  test('repositories verified at different commits keep a per-repository map', () => {
    const gate = verificationGateResult([
      failedRepo({ status: 'passed', exitCode: 0, verifiedCommit: commit }),
      failedRepo({ repo: 'repo-b', status: 'passed', exitCode: 0, verifiedCommit: other }),
    ])
    assert.equal(gate.verifiedCommit, undefined, 'one top-level commit would be ambiguous')
    assert.deepEqual(gate.verifiedCommits, { 'repo-a': commit, 'repo-b': other })
  })
})

describe('invalid workspace verification config evidence', () => {
  test('every judged repository becomes invalid-config and the gate fails read-ably', () => {
    const summary = 'Invalid Workspace verification config at /ws/.scratch/verify-config.json: '
      + 'it is not valid JSON. Verification did not run and was not skipped.'
    const results = invalidVerificationConfigResults([
      { repo: 'repo-a', requirementWorktree: '/ws/repo-a' },
      { repo: 'repo-b', requirementWorktree: '/ws/repo-b' },
    ], summary)
    assert.deepEqual(results.map(result => [result.repo, result.requirementPath, result.status, result.durationMs]), [
      ['repo-a', '/ws/repo-a', 'invalid-config', 0],
      ['repo-b', '/ws/repo-b', 'invalid-config', 0],
    ])
    assert.equal(results.every(result => result.summary === summary), true)

    const gate = verificationGateResult(results)
    assert.equal(gate.outcome, 'failed')
    assert.equal(gate.repos.length, 2)
    assert.equal(gate.unresolved.length, 2)
    for (const line of gate.unresolved) assert.ok(line.includes(summary))
    assert.ok(gate.verification.some(line => line.includes('repository "repo-b"')))
    assert.match(gate.message, /verify-config\.json/)
    assert.match(gate.message, /not skipped/)
  })

  test('an empty repository list keeps the invalid config from silently passing', () => {
    assert.deepEqual(invalidVerificationConfigResults([], 'bad config'), [])
  })
})
