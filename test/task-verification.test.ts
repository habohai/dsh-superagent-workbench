import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import {
  DIRTY_WORKTREE_AFTER_VERIFICATION,
  VERIFICATION_COMMAND_FIX_HINT_EN,
  affectedConfigSignature,
  VERIFICATION_COMMAND_FIX_HINT_ZH,
  extractVerificationFailures,
  failureSummaryText,
  invalidVerificationConfigResults,
  isDocumentationPath,
  pathMatchesAffectedPattern,
  planVerificationSelection,
  previousDirtyWorktreeVerdict,
  readVerificationLedger,
  recordVerificationFailureLog,
  recordVerificationLedgerPass,
  renderAffectedCommand,
  selectAffectedTests,
  summarizeCommandOutput,
  verificationCommandFixHint,
  verificationEvidence,
  verificationFailureFacts,
  verificationGateResult,
  verifyRequirementWorktree,
} from '../src/task-verification.js'
import type {
  VerificationLedgerPass,
  VerificationLedgerRepoEntry,
  VerificationRepoResult,
} from '../src/task-verification.js'
import type { GitRunner } from '../src/git-runner.js'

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


// ---------------------------------------------------------------------------
// verify-efficiency/02: verified-HEAD reuse, docs-only skip, affected tests
// ---------------------------------------------------------------------------

const HEAD_OLD = 'a'.repeat(40)
const HEAD_NEW = 'b'.repeat(40)
const BASE_CONFIG = { command: 'pnpm check', timeoutMs: 10_000 }

function ledgerPassAt(head: string, overrides: Partial<VerificationLedgerPass> = {}): VerificationLedgerPass {
  return {
    head,
    kind: 'full',
    fullCommand: 'pnpm check',
    command: 'pnpm check',
    at: '2026-12-28T00:00:00.000Z',
    taskId: '01-old',
    ...overrides,
  }
}

function ledgerEntryAt(head: string, overrides: Partial<VerificationLedgerPass> = {}): VerificationLedgerRepoEntry {
  const pass = ledgerPassAt(head, overrides)
  return { lastFullVerifiedHead: head, lastFullVerified: pass, lastPassed: pass }
}

function fakeGit(input: {
  diffs?: Record<string, string[]>
  ancestry?: Record<string, boolean>
}): GitRunner & { calls: string[][] } {
  const calls: string[][] = []
  return {
    calls,
    async run(args) {
      calls.push([...args])
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
        const from = args[2] ?? ''
        const to = args[3] ?? ''
        if (input.ancestry?.[`${from}..${to}`] === false) {
          throw new Error(`fatal: ${from} is not an ancestor of ${to}`)
        }
        return { stdout: '', stderr: '' }
      }
      if (args[0] === 'diff' && args[1] === '--name-only') {
        assert.ok(args.includes('--no-renames'), 'the changed-path diff disables rename detection')
        const [from = '', to = ''] = args.filter(arg => arg !== '--no-renames').slice(2)
        return { stdout: (input.diffs?.[`${from}..${to}`] ?? []).join('\n'), stderr: '' }
      }
      throw new Error(`unexpected git command: ${args.join(' ')}`)
    },
  }
}

describe('verified-HEAD reuse, docs-only skip and affected selection policy', () => {
  test('the same requirement HEAD reuses the last passing result and runs no command', async () => {
    const git = fakeGit({})
    const plan = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_OLD,
      config: BASE_CONFIG,
      ledgerEntry: ledgerEntryAt(HEAD_OLD),
      git,
    })
    assert.equal(plan.evidence.mode, 'reused')
    assert.equal(plan.evidence.reuseBasis, 'same-head')
    assert.equal(plan.evidence.verifiedHead, HEAD_OLD)
    assert.equal(plan.evidence.reusedVerifiedHead, HEAD_OLD)
    assert.equal(plan.evidence.reusedKind, 'full')
    assert.equal(plan.evidence.reusedFromTask, '01-old')
    assert.equal(plan.affected, undefined)
    assert.equal(git.calls.length, 0, 'same-HEAD reuse needs no git diff')
    assert.match(plan.evidence.reason, /same HEAD/)
  })

  test('a docs-only change since the last passing result is reused without running a command', async () => {
    const git = fakeGit({
      diffs: { [`${HEAD_OLD}..${HEAD_NEW}`]: ['docs/guide.md', 'README.md', 'docs/notes/verify.md'] },
    })
    const plan = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: BASE_CONFIG,
      ledgerEntry: ledgerEntryAt(HEAD_OLD),
      git,
    })
    assert.equal(plan.evidence.mode, 'reused')
    assert.equal(plan.evidence.reuseBasis, 'docs-only')
    assert.equal(plan.evidence.verifiedHead, HEAD_NEW)
    assert.equal(plan.evidence.reusedVerifiedHead, HEAD_OLD)
    assert.deepEqual(plan.evidence.changedPaths, ['docs/guide.md', 'README.md', 'docs/notes/verify.md'])
    assert.match(plan.evidence.reason, /documentation\/non-code/)
  })

  test('a rename is diffed as the old path plus the new one, so moving source into docs/ cannot be a docs-only reuse', async () => {
    // git diff --name-only --no-renames reports a pure rename as the deleted
    // old path plus the added new path; the old source path is still seen.
    const git = fakeGit({
      diffs: { [`${HEAD_OLD}..${HEAD_NEW}`]: ['docs/a.md', 'src/a.ts'] },
    })
    const mapped = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: {
        command: 'pnpm check',
        timeoutMs: 10_000,
        affected: {
          command: 'pnpm run test:affected -- {tests}',
          timeoutMs: 4_000,
          map: { 'src/a.ts': ['test/a.test.ts'] },
        },
      },
      ledgerEntry: ledgerEntryAt(HEAD_OLD),
      git,
      pathExists: async () => true,
    })
    assert.equal(mapped.evidence.mode, 'affected')
    assert.deepEqual(mapped.evidence.changedPaths, ['docs/a.md', 'src/a.ts'])
    assert.deepEqual(mapped.evidence.selectedTests, ['test/a.test.ts'])
    assert.ok(git.calls.some(call => call[0] === 'diff' && call.includes('--no-renames')),
      'the changed-path diff turns rename detection off')

    // The old source path is still unmatched: undecidable -> full fallback.
    const unknownGit = fakeGit({
      diffs: { [`${HEAD_OLD}..${HEAD_NEW}`]: ['docs/b.md', 'src/b.ts'] },
    })
    const unknown = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: {
        command: 'pnpm check',
        timeoutMs: 10_000,
        affected: {
          command: 'pnpm run test:affected -- {tests}',
          timeoutMs: 4_000,
          map: { 'src/a.ts': ['test/a.test.ts'] },
        },
      },
      ledgerEntry: ledgerEntryAt(HEAD_OLD),
      git: unknownGit,
      pathExists: async () => true,
    })
    assert.equal(unknown.evidence.mode, 'full')
    assert.equal(unknown.evidence.fallback, true)
    assert.match(unknown.evidence.reason, /src\/b\.ts/)
  })

  test('a configured command with surrounding whitespace still matches the ledger for same-HEAD and docs-only reuse', async () => {
    const padded = '  pnpm check  '
    const sameHead = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_OLD,
      config: { command: padded, timeoutMs: 10_000 },
      ledgerEntry: ledgerEntryAt(HEAD_OLD, { fullCommand: padded }),
      git: fakeGit({}),
    })
    assert.equal(sameHead.evidence.mode, 'reused')
    assert.equal(sameHead.evidence.reuseBasis, 'same-head')

    const docsOnly = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: { command: padded, timeoutMs: 10_000 },
      ledgerEntry: ledgerEntryAt(HEAD_OLD, { fullCommand: 'pnpm check' }),
      git: fakeGit({ diffs: { [`${HEAD_OLD}..${HEAD_NEW}`]: ['docs/guide.md'] } }),
    })
    assert.equal(docsOnly.evidence.mode, 'reused')
    assert.equal(docsOnly.evidence.reuseBasis, 'docs-only')

    // Trimming does not make a genuinely different command reusable.
    const changed = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_OLD,
      config: { command: '  pnpm check --new  ', timeoutMs: 10_000 },
      ledgerEntry: ledgerEntryAt(HEAD_OLD, { fullCommand: padded }),
      git: fakeGit({}),
    })
    assert.equal(changed.evidence.mode, 'full')
    assert.match(changed.evidence.reason, /changed since the last full verification/)
  })

  test('code changes select only the impacted tests from the changed paths', async () => {
    const git = fakeGit({
      diffs: { [`${HEAD_OLD}..${HEAD_NEW}`]: ['src/task-verification.ts', 'docs/guide.md'] },
    })
    const plan = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: {
        command: 'pnpm check',
        timeoutMs: 10_000,
        affected: {
          command: 'pnpm run test:affected -- {tests}',
          timeoutMs: 4_000,
          map: { 'src/task-verification.ts': ['test/task-verification.test.ts'] },
        },
      },
      ledgerEntry: ledgerEntryAt(HEAD_OLD),
      git,
      pathExists: async () => true,
    })
    assert.equal(plan.evidence.mode, 'affected')
    assert.deepEqual(plan.evidence.selectedTests, ['test/task-verification.test.ts'])
    assert.deepEqual(plan.evidence.changedPaths, ['src/task-verification.ts', 'docs/guide.md'])
    assert.equal(plan.affected?.timeoutMs, 4_000)
    assert.match(plan.affected?.command ?? '', /test:affected -- 'test\/task-verification\.test\.ts'$/)
    assert.equal(plan.affected?.env?.SUPERAGENT_VERIFY_CHANGED_PATHS, 'src/task-verification.ts\ndocs/guide.md')
    assert.equal(plan.affected?.env?.SUPERAGENT_VERIFY_BASE_HEAD, HEAD_OLD)
    assert.equal(plan.affected?.env?.SUPERAGENT_VERIFY_HEAD, HEAD_NEW)
    assert.equal(plan.affected?.env?.SUPERAGENT_VERIFY_SELECTED_TESTS, 'test/task-verification.test.ts')
  })

  test('an unknown changed path falls back to the full verification instead of passing', async () => {
    const git = fakeGit({ diffs: { [`${HEAD_OLD}..${HEAD_NEW}`]: ['src/task-verification.ts', 'src/unknown.ts'] } })
    const plan = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: {
        command: 'pnpm check',
        timeoutMs: 10_000,
        affected: {
          command: 'pnpm run test:affected -- {tests}',
          timeoutMs: 4_000,
          map: { 'src/task-verification.ts': ['test/task-verification.test.ts'] },
        },
      },
      ledgerEntry: ledgerEntryAt(HEAD_OLD),
      git,
      pathExists: async () => true,
    })
    assert.equal(plan.evidence.mode, 'full')
    assert.equal(plan.evidence.fallback, true)
    assert.equal(plan.affected, undefined)
    assert.match(plan.evidence.reason, /src\/unknown\.ts/)
    assert.match(plan.evidence.reason, /safe fallback to the full verification/)
  })

  test('a code change with no affected selection configured still runs the full command', async () => {
    const git = fakeGit({ diffs: { [`${HEAD_OLD}..${HEAD_NEW}`]: ['src/task-verification.ts'] } })
    const plan = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: BASE_CONFIG,
      ledgerEntry: ledgerEntryAt(HEAD_OLD),
      git,
    })
    assert.equal(plan.evidence.mode, 'full')
    assert.equal(plan.evidence.fallback, true)
    assert.match(plan.evidence.reason, /no affected-test selection is configured/)
  })

  test('a new HEAD with no valid previous pass must run the full verification', async () => {
    const git = fakeGit({})
    const plan = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: BASE_CONFIG,
      git,
    })
    assert.equal(plan.evidence.mode, 'full')
    assert.equal(plan.evidence.fallback, undefined)
    assert.match(plan.evidence.reason, /no passing full verification is recorded/)
    assert.equal(git.calls.length, 0, 'without a baseline there is no diff to inspect')

    // A ledger whose last pass is for another command is not a valid previous pass either.
    const changed = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: { command: 'pnpm check --new', timeoutMs: 10_000 },
      ledgerEntry: ledgerEntryAt(HEAD_NEW),
      git,
    })
    assert.equal(changed.evidence.mode, 'full')
    assert.match(changed.evidence.reason, /changed since the last full verification/)
  })

  test('a last verified head that is not an ancestor makes the gate fall back to the full command', async () => {
    const git = fakeGit({ ancestry: { [`${HEAD_OLD}..${HEAD_NEW}`]: false } })
    const plan = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: {
        command: 'pnpm check',
        timeoutMs: 10_000,
        affected: { command: 'x {tests}', timeoutMs: 1_000, map: { '**': ['test/a.test.ts'] } },
      },
      ledgerEntry: ledgerEntryAt(HEAD_OLD),
      git,
      pathExists: async () => true,
    })
    assert.equal(plan.evidence.mode, 'full')
    assert.equal(plan.evidence.fallback, true)
    assert.match(plan.evidence.reason, /cannot prove|not an ancestor/)
  })

  test('a mapped test that does not exist falls back to the full verification', async () => {
    const git = fakeGit({ diffs: { [`${HEAD_OLD}..${HEAD_NEW}`]: ['src/task-verification.ts'] } })
    const plan = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: {
        command: 'pnpm check',
        timeoutMs: 10_000,
        affected: {
          command: 'pnpm run test:affected -- {tests}',
          timeoutMs: 4_000,
          map: { 'src/task-verification.ts': ['test/does-not-exist.test.ts'] },
        },
      },
      ledgerEntry: ledgerEntryAt(HEAD_OLD),
      git,
      pathExists: async () => false,
    })
    assert.equal(plan.evidence.mode, 'full')
    assert.equal(plan.evidence.fallback, true)
    assert.match(plan.evidence.reason, /do not exist/)
  })

  test('an affected pass is reused only while the affected selection config is unchanged', async () => {
    const affected = {
      command: 'pnpm run test:affected -- {tests}',
      timeoutMs: 1_000,
      map: { 'src/a.ts': ['test/a.test.ts'] },
    }
    const pass = ledgerPassAt(HEAD_NEW, {
      kind: 'affected',
      command: "pnpm run test:affected -- 'test/a.test.ts'",
      selectedTests: ['test/a.test.ts'],
      affectedSignature: affectedConfigSignature(affected),
    })
    const entry: VerificationLedgerRepoEntry = {
      ...ledgerEntryAt(HEAD_OLD),
      lastPassed: pass,
    }
    const git = fakeGit({ diffs: { [`${HEAD_OLD}..${HEAD_NEW}`]: ['src/a.ts'] } })
    const reused = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: { command: 'pnpm check', timeoutMs: 10_000, affected },
      ledgerEntry: entry,
      git,
      pathExists: async () => true,
    })
    assert.equal(reused.evidence.mode, 'reused')
    assert.equal(reused.evidence.reuseBasis, 'same-head')
    assert.equal(reused.evidence.reusedKind, 'affected')

    // The mapping changed after the affected pass: the old selection no longer
    // proves anything, so the gate selects again with the current mapping.
    const changedMap = { command: affected.command, timeoutMs: affected.timeoutMs, map: { 'src/a.ts': ['test/other.test.ts'] } }
    const reselected = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: { command: 'pnpm check', timeoutMs: 10_000, affected: changedMap },
      ledgerEntry: entry,
      git,
      pathExists: async () => true,
    })
    assert.equal(reselected.evidence.mode, 'affected')
    assert.deepEqual(reselected.evidence.selectedTests, ['test/other.test.ts'])

    // A full pass is not invalidated by an affected-config change.
    const fullEntry = ledgerEntryAt(HEAD_NEW)
    const fullReused = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_NEW,
      config: { command: 'pnpm check', timeoutMs: 10_000, affected: changedMap },
      ledgerEntry: fullEntry,
      git,
    })
    assert.equal(fullReused.evidence.mode, 'reused')
    assert.equal(fullReused.evidence.reusedKind, 'full')
  })

  test('documentation paths are classified and globs match path segments', () => {
    for (const path of ['README.md', 'docs/guide.md', 'docs/images/arch.png', 'docs/LICENSE', 'a/b/guide.rst', 'notes.txt']) {
      assert.equal(isDocumentationPath(path), true, path)
    }
    for (const path of ['src/task-verification.ts', 'package.json', 'pnpm-lock.yaml', 'test/foo.test.ts', 'docs-build.ts']) {
      assert.equal(isDocumentationPath(path), false, path)
    }
    assert.equal(pathMatchesAffectedPattern('src/task-verification.ts', 'src/**'), true)
    assert.equal(pathMatchesAffectedPattern('src/deep/nested/file.ts', 'src/**'), true)
    assert.equal(pathMatchesAffectedPattern('test/a.test.ts', '**/*.test.ts'), true)
    assert.equal(pathMatchesAffectedPattern('a.test.ts', '**/*.test.ts'), true)
    assert.equal(pathMatchesAffectedPattern('README.md', '*.md'), true)
    assert.equal(pathMatchesAffectedPattern('docs/guide.md', '*.md'), false)
    assert.equal(pathMatchesAffectedPattern('src/a.ts', '*.ts'), false)
    assert.equal(pathMatchesAffectedPattern('src/a.ts', 'test/**'), false)
  })

  test('selectAffectedTests rejects any unmatched path and never returns an empty pass', () => {
    const map = { 'src/a.ts': ['test/a.test.ts'], 'src/b.ts': ['test/b.test.ts'] }
    assert.deepEqual(selectAffectedTests(['src/a.ts'], { map }), { ok: true, tests: ['test/a.test.ts'] })
    assert.deepEqual(
      selectAffectedTests(['src/a.ts', 'src/b.ts'], { map }),
      { ok: true, tests: ['test/a.test.ts', 'test/b.test.ts'] },
    )
    const unmatched = selectAffectedTests(['src/a.ts', 'src/c.ts'], { map })
    assert.equal(unmatched.ok, false)
    assert.deepEqual(unmatched.ok ? [] : unmatched.unmatched, ['src/c.ts'])
    assert.equal(selectAffectedTests(['src/a.ts'], undefined).ok, false)
    assert.equal(selectAffectedTests(['src/a.ts'], { map: {} }).ok, false)
    assert.match(renderAffectedCommand('run {tests} now', ['test/a.test.ts']), /^run 'test\/a\.test\.ts' now$/)
    assert.match(renderAffectedCommand('run', ["test/it's.test.ts"]), /^run 'test\/it'\\''s\.test\.ts'$/)
  })

  test('the evidence and the gate message name the verified head, selected tests, reuse and fallback', () => {
    const head = HEAD_NEW
    const affected = verificationGateResult([failedRepo({
      status: 'passed',
      exitCode: 0,
      verifiedCommit: head,
      verifiedHead: head,
      command: "pnpm run test:affected -- 'test/a.test.ts'",
      durationMs: 10,
      selection: {
        mode: 'affected',
        verifiedHead: head,
        reason: 'changed code paths map to the selected impacted tests: test/a.test.ts',
        changedPaths: ['src/a.ts'],
        selectedTests: ['test/a.test.ts'],
      },
      selectedTests: ['test/a.test.ts'],
      summary: 'exit 0 in 10ms; all good',
    })])
    assert.equal(affected.outcome, 'passed')
    assert.equal(affected.verifiedHead, head)
    const evidence = affected.verification.join('\n')
    assert.match(evidence, new RegExp(`verified head ${head}`))
    assert.match(evidence, /selected tests: test\/a\.test\.ts/)
    assert.match(evidence, /verification selection: affected tests/)
    assert.match(affected.message, /selected tests: test\/a\.test\.ts/)
    assert.match(evidence, /verified commit/)

    const reused = verificationGateResult([failedRepo({
      status: 'passed',
      exitCode: 0,
      verifiedCommit: head,
      verifiedHead: head,
      selection: {
        mode: 'reused',
        verifiedHead: head,
        reason: 'only documentation/non-code paths changed',
        reuseBasis: 'docs-only',
        reusedKind: 'full',
        reusedVerifiedHead: HEAD_OLD,
        reusedFromTask: '01-old',
        reusedAt: '2026-12-28T00:00:00.000Z',
        changedPaths: ['docs/guide.md'],
      },
      summary: 'reused',
    })])
    assert.equal(reused.outcome, 'passed')
    const reusedEvidence = reused.verification.join('\n')
    assert.match(reusedEvidence, /passed \(reused; no command ran\)/)
    assert.match(reusedEvidence, new RegExp(`verified head ${head}`))
    assert.match(reusedEvidence, new RegExp(`reused the passing full verification recorded for verified head ${HEAD_OLD}`))
    assert.match(reusedEvidence, /basis: docs-only/)
    assert.match(reusedEvidence, /verification reused for verified head/)
    assert.match(reused.message, /verification reused for verified head/)

    const fallback = verificationGateResult([failedRepo({
      status: 'passed',
      exitCode: 0,
      verifiedCommit: head,
      verifiedHead: head,
      selection: {
        mode: 'full',
        verifiedHead: head,
        reason: 'changed path src/unknown.ts has no affected-test mapping; safe fallback to the full verification',
        changedPaths: ['src/unknown.ts'],
        fallback: true,
      },
      summary: 'exit 0',
    })])
    assert.match(fallback.verification.join('\n'), /verification selection: full \(fallback\)/)
    assert.match(fallback.verification.join('\n'), /src\/unknown\.ts/)
    assert.match(fallback.message, /safe fallback to the full verification/)
  })

  test('a reused repo result keeps the verified head and its passing evidence line', () => {
    const lines = verificationEvidence({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      status: 'passed',
      durationMs: 0,
      attempts: 0,
      verifiedCommit: HEAD_NEW,
      verifiedHead: HEAD_NEW,
      selection: {
        mode: 'reused',
        verifiedHead: HEAD_NEW,
        reason: 'requirement HEAD is the same HEAD as the last passing full verification',
        reuseBasis: 'same-head',
        reusedKind: 'full',
        reusedVerifiedHead: HEAD_NEW,
        reusedFromTask: '01-old',
        reusedAt: '2026-12-28T00:00:00.000Z',
      },
      summary: 'reused pass',
    })
    assert.equal(lines.length, 1)
    assert.match(lines[0] ?? '', /passed \(reused; no command ran\)/)
    assert.match(lines[0] ?? '', /same-head/)
    assert.doesNotMatch(lines[0] ?? '', /exit 0/)
  })
})

describe('verification ledger', () => {
  function passedResult(overrides: Partial<VerificationRepoResult> = {}): VerificationRepoResult {
    return {
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      status: 'passed',
      command: 'pnpm check',
      timeoutMs: 10_000,
      durationMs: 1,
      verifiedCommit: HEAD_OLD,
      verifiedHead: HEAD_OLD,
      summary: 'exit 0 in 1ms',
      ...overrides,
    }
  }

  test('records a full pass then an affected pass without moving lastFullVerifiedHead', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'verify-ledger-'))
    const initial = await readVerificationLedger({ workspace, feature: 'demo' })
    assert.deepEqual(initial.ledger, { version: 1, repos: {} })
    assert.equal(initial.warning, undefined)

    const full = await recordVerificationLedgerPass({
      workspace,
      feature: 'demo',
      repo: 'repo-a',
      taskId: '01-full',
      result: passedResult({
        selection: {
          mode: 'full',
          verifiedHead: HEAD_OLD,
          reason: 'no previous pass',
        },
      }),
      fullCommand: 'pnpm check',
      now: new Date('2026-12-28T01:00:00.000Z'),
    })
    assert.equal(full?.kind, 'full')
    assert.equal(full?.head, HEAD_OLD)

    const afterFull = await readVerificationLedger({ workspace, feature: 'demo' })
    assert.equal(afterFull.ledger.repos['repo-a']?.lastFullVerifiedHead, HEAD_OLD)
    assert.equal(afterFull.ledger.repos['repo-a']?.lastFullVerified?.taskId, '01-full')
    assert.equal(afterFull.ledger.repos['repo-a']?.lastPassed?.kind, 'full')
    assert.equal(afterFull.warning, undefined)
    assert.equal(existsSync(join(workspace, '.scratch', 'demo', 'verification-ledger.json')), true)

    const affected = await recordVerificationLedgerPass({
      workspace,
      feature: 'demo',
      repo: 'repo-a',
      taskId: '02-affected',
      result: passedResult({
        verifiedCommit: HEAD_NEW,
        verifiedHead: HEAD_NEW,
        command: "pnpm run test:affected -- 'test/a.test.ts'",
        logPath: '.scratch/demo/verifications/02.log',
        selection: {
          mode: 'affected',
          verifiedHead: HEAD_NEW,
          reason: 'changed code paths map to the selected impacted tests',
          changedPaths: ['src/a.ts'],
          selectedTests: ['test/a.test.ts'],
        },
        selectedTests: ['test/a.test.ts'],
      }),
      fullCommand: 'pnpm check',
      now: new Date('2026-12-28T02:00:00.000Z'),
    })
    assert.equal(affected?.kind, 'affected')
    assert.deepEqual(affected?.selectedTests, ['test/a.test.ts'])

    const afterAffected = await readVerificationLedger({ workspace, feature: 'demo' })
    assert.equal(afterAffected.ledger.repos['repo-a']?.lastFullVerifiedHead, HEAD_OLD,
      'an affected pass never moves the full-verification baseline')
    assert.equal(afterAffected.ledger.repos['repo-a']?.lastFullVerified?.taskId, '01-full')
    assert.equal(afterAffected.ledger.repos['repo-a']?.lastPassed?.kind, 'affected')
    assert.equal(afterAffected.ledger.repos['repo-a']?.lastPassed?.head, HEAD_NEW)
    assert.equal(afterAffected.ledger.repos['repo-a']?.lastPassed?.logPath, '.scratch/demo/verifications/02.log')
  })

  test('the full command is normalized (trimmed) on write and when an older ledger is read', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'verify-ledger-command-trim-'))
    const recorded = await recordVerificationLedgerPass({
      workspace,
      feature: 'demo',
      repo: 'repo-a',
      taskId: '01-padded',
      result: passedResult(),
      fullCommand: '  pnpm check\t',
      now: new Date('2026-12-28T03:00:00.000Z'),
    })
    assert.equal(recorded?.fullCommand, 'pnpm check')
    assert.equal(recorded?.command, 'pnpm check')
    const written = await readVerificationLedger({ workspace, feature: 'demo' })
    assert.equal(written.ledger.repos['repo-a']?.lastPassed?.fullCommand, 'pnpm check')
    assert.equal(written.ledger.repos['repo-a']?.lastFullVerified?.fullCommand, 'pnpm check')

    // Simulate a ledger written before trimming: reading normalizes it too, so
    // the same-HEAD reuse comparison still hits.
    const path = join(workspace, '.scratch', 'demo', 'verification-ledger.json')
    await writeFile(path, JSON.stringify({
      version: 1,
      repos: {
        'repo-a': {
          lastFullVerifiedHead: HEAD_OLD,
          lastFullVerified: ledgerPassAt(HEAD_OLD, { fullCommand: '  pnpm check  ' }),
          lastPassed: ledgerPassAt(HEAD_OLD, { fullCommand: '  pnpm check  ' }),
        },
      },
    }), 'utf8')
    const legacy = await readVerificationLedger({ workspace, feature: 'demo' })
    assert.equal(legacy.ledger.repos['repo-a']?.lastPassed?.fullCommand, 'pnpm check')
    assert.equal(legacy.ledger.repos['repo-a']?.lastFullVerified?.fullCommand, 'pnpm check')
    const plan = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_OLD,
      config: { command: '  pnpm check  ', timeoutMs: 10_000 },
      ledgerEntry: legacy.ledger.repos['repo-a'],
      git: fakeGit({}),
    })
    assert.equal(plan.evidence.mode, 'reused')
    assert.equal(plan.evidence.reuseBasis, 'same-head')
  })

  test('a reused result writes nothing and an invalid ledger falls back to the full command', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'verify-ledger-invalid-'))
    const written = await recordVerificationLedgerPass({
      workspace,
      feature: 'demo',
      repo: 'repo-a',
      taskId: '01',
      result: passedResult({
        selection: { mode: 'reused', verifiedHead: HEAD_OLD, reason: 'x', reuseBasis: 'same-head' },
        durationMs: 0,
        attempts: 0,
      }),
      fullCommand: 'pnpm check',
    })
    assert.equal(written, undefined)
    assert.equal(existsSync(join(workspace, '.scratch', 'demo', 'verification-ledger.json')), false)

    const path = join(workspace, '.scratch', 'demo', 'verification-ledger.json')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'not json', 'utf8')
    const invalid = await readVerificationLedger({ workspace, feature: 'demo' })
    assert.deepEqual(invalid.ledger, { version: 1, repos: {} })
    assert.match(invalid.warning ?? '', /not valid JSON/)

    const plan = await planVerificationSelection({
      repo: 'repo-a',
      requirementPath: '/workspace/repo-a',
      head: HEAD_OLD,
      config: BASE_CONFIG,
      ledgerEntry: undefined,
      ledgerWarning: invalid.warning,
      git: fakeGit({}),
    })
    assert.equal(plan.evidence.mode, 'full')
    assert.match(plan.evidence.reason, /not valid JSON/)
  })
})

// ---------------------------------------------------------------------------
// verifyRequirementWorktree end-to-end: real git repo, real command runs
// ---------------------------------------------------------------------------

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

const realGit: GitRunner = {
  async run(args, options) {
    const stdout = execFileSync('git', [...args], {
      cwd: options.cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { stdout, stderr: '' }
  },
}

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function writeRepoFile(repo: string, relative: string, content: string): void {
  const target = join(repo, relative)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content, 'utf8')
}

function commitRepoFile(repo: string, relative: string, content: string, message: string): string {
  writeRepoFile(repo, relative, content)
  runGit(repo, 'add', '--', relative)
  runGit(repo, 'commit', '-m', message)
  return runGit(repo, 'rev-parse', 'HEAD').trim()
}

async function setupVerificationRepo(): Promise<{
  root: string
  repo: string
  marker: string
  count: () => number
}> {
  const root = await mkdtemp(join(tmpdir(), 'verify-reuse-repo-'))
  const repo = join(root, 'repo')
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'test'), { recursive: true })
  mkdirSync(join(repo, 'docs'), { recursive: true })
  runGit(repo, 'init', '-q')
  runGit(repo, 'config', 'user.name', 'Verify Test')
  runGit(repo, 'config', 'user.email', 'verify-test@example.invalid')
  writeRepoFile(repo, 'src/a.ts', 'export const a = 1\n')
  writeRepoFile(repo, 'src/other.ts', 'export const other = 1\n')
  writeRepoFile(repo, 'test/a.test.ts', '// test a\n')
  writeRepoFile(repo, 'docs/guide.md', '# Guide\n')
  writeRepoFile(repo, 'README.md', '# Demo\n')
  runGit(repo, 'add', '--', '.')
  runGit(repo, 'commit', '-m', 'initial')
  const marker = join(root, 'runs.txt')
  return {
    root,
    repo,
    marker,
    count: () => {
      try {
        return (readFileSync(marker, 'utf8').match(/[FA]/gu) ?? []).length
      } catch {
        return 0
      }
    },
  }
}

function recordingCommand(marker: string, tag: string, extra = ''): string {
  const script = `require('fs').appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(tag)})`
  return `${shellQuote(process.execPath)} -e ${shellQuote(script)}${extra === '' ? '' : ` ${extra}`}`
}

/**
 * A verification command that appends its tag and, the first time it runs,
 * commits one file while it is running — a concurrent HEAD move.
 */
function bumpingCommand(marker: string, tag: string, flag: string, relative: string, content: string): string {
  const script = [
    "const fs = require('fs')",
    "const cp = require('child_process')",
    "const path = require('path')",
    `fs.appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(tag)})`,
    `if (!fs.existsSync(${JSON.stringify(flag)})) {`,
    `  fs.writeFileSync(${JSON.stringify(flag)}, 'bumped')`,
    `  fs.mkdirSync(path.dirname(${JSON.stringify(relative)}), { recursive: true })`,
    `  fs.writeFileSync(${JSON.stringify(relative)}, ${JSON.stringify(content)})`,
    `  cp.execFileSync('git', ['add', '--', ${JSON.stringify(relative)}])`,
    "  cp.execFileSync('git', ['commit', '-m', 'concurrent change during verification'])",
    '}',
  ].join('\n')
  return `${shellQuote(process.execPath)} -e ${shellQuote(script)}`
}

describe('verifyRequirementWorktree verified-HEAD reuse and affected runs', () => {
  test('same HEAD and docs-only changes reuse a passing result; a code change runs only the impacted tests', async () => {
    const { repo, marker, count } = await setupVerificationRepo()
    const fullCommand = recordingCommand(marker, 'F')
    const affectedCommand = recordingCommand(marker, 'A', '{tests}')
    const config = {
      command: fullCommand,
      timeoutMs: 20_000,
      affected: {
        command: affectedCommand,
        timeoutMs: 20_000,
        map: { 'src/a.ts': ['test/a.test.ts'] },
      },
    }

    // No ledger → the full command runs and records the fully verified head.
    const first = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
    })
    assert.equal(first.status, 'passed', first.summary)
    assert.equal(first.selection?.mode, 'full')
    assert.equal(first.verifiedHead, first.verifiedCommit)
    assert.equal(count(), 1)
    // Read the ledger through its real read path (under the same temp root).
    const workspaceRoot = join(repo, '..')
    await recordVerificationLedgerPass({
      workspace: workspaceRoot,
      feature: 'demo',
      repo: 'repo-a',
      taskId: '01-first',
      result: first,
      fullCommand,
    })
    const ledger = await readVerificationLedger({ workspace: workspaceRoot, feature: 'demo' })
    assert.equal(ledger.ledger.repos['repo-a']?.lastFullVerifiedHead, first.verifiedHead)

    // Same HEAD → reused, no command run.
    const same = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
      ledgerEntry: ledger.ledger.repos['repo-a'],
    })
    assert.equal(same.status, 'passed', same.summary)
    assert.equal(same.selection?.mode, 'reused')
    assert.equal(same.selection?.reuseBasis, 'same-head')
    assert.equal(same.verifiedHead, first.verifiedHead)
    assert.equal(same.durationMs, 0)
    assert.equal(count(), 1, 'same-HEAD reuse runs no command')

    // Docs-only change → reused without running a command.
    commitRepoFile(repo, 'docs/guide.md', '# Guide\nmore docs\n', 'docs update')
    const afterDocs = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
      ledgerEntry: ledger.ledger.repos['repo-a'],
    })
    assert.equal(afterDocs.status, 'passed', afterDocs.summary)
    assert.equal(afterDocs.selection?.mode, 'reused')
    assert.equal(afterDocs.selection?.reuseBasis, 'docs-only')
    assert.deepEqual(afterDocs.selection?.changedPaths, ['docs/guide.md'])
    assert.equal(count(), 1, 'a docs-only change runs no command')

    // Code change → runs only the mapped impacted test path.
    const codeHead = commitRepoFile(repo, 'src/a.ts', 'export const a = 2\n', 'change src/a.ts')
    const affected = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
      ledgerEntry: ledger.ledger.repos['repo-a'],
    })
    assert.equal(affected.status, 'passed', affected.summary)
    assert.equal(affected.selection?.mode, 'affected')
    assert.deepEqual(affected.selectedTests, ['test/a.test.ts'])
    assert.equal(affected.verifiedHead, codeHead)
    assert.match(affected.command ?? '', /test\/a\.test\.ts/)
    assert.equal(count(), 2, 'the affected command ran once')
    assert.equal(readFileSync(marker, 'utf8'), 'FA')
  })

  test('an unknown changed path falls back to the full command; a new HEAD without a pass runs full', async () => {
    const { repo, marker, count } = await setupVerificationRepo()
    const fullCommand = recordingCommand(marker, 'F')
    const config = {
      command: fullCommand,
      timeoutMs: 20_000,
      affected: {
        command: recordingCommand(marker, 'A', '{tests}'),
        timeoutMs: 20_000,
        map: { 'src/a.ts': ['test/a.test.ts'] },
      },
    }
    const first = await verifyRequirementWorktree({ repo: 'repo-a', requirementPath: repo, config, git: realGit })
    assert.equal(first.status, 'passed')
    const workspaceRoot = join(repo, '..')
    await recordVerificationLedgerPass({
      workspace: workspaceRoot, feature: 'demo', repo: 'repo-a', taskId: '01-first', result: first, fullCommand,
    })
    const ledger = await readVerificationLedger({ workspace: workspaceRoot, feature: 'demo' })

    // Unknown changed path (src/other.ts has no mapping) → safe full fallback.
    commitRepoFile(repo, 'src/other.ts', 'export const other = 2\n', 'change unmapped file')
    const fallback = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
      ledgerEntry: ledger.ledger.repos['repo-a'],
    })
    assert.equal(fallback.status, 'passed', fallback.summary)
    assert.equal(fallback.selection?.mode, 'full')
    assert.equal(fallback.selection?.fallback, true)
    assert.match(fallback.selection?.reason ?? '', /src\/other\.ts/)
    assert.equal(count(), 2, 'the full command ran as the safe fallback')
    assert.equal(readFileSync(marker, 'utf8'), 'FF')

    // A new HEAD with no ledger pass at all → the full command, not a reuse.
    const fresh = await setupVerificationRepo()
    const freshFull = recordingCommand(fresh.marker, 'F')
    const freshResult = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: fresh.repo,
      config: { command: freshFull, timeoutMs: 20_000 },
      git: realGit,
    })
    assert.equal(freshResult.status, 'passed')
    assert.equal(freshResult.selection?.mode, 'full')
    assert.equal(freshResult.selection?.fallback, undefined)
    assert.equal(fresh.count(), 1)
  })

  test('a dirty worktree is still refused before any reuse is claimed', async () => {
    const { repo } = await setupVerificationRepo()
    const config = { command: recordingCommand(join(repo, '..', 'runs.txt'), 'F'), timeoutMs: 20_000 }
    const first = await verifyRequirementWorktree({ repo: 'repo-a', requirementPath: repo, config, git: realGit })
    assert.equal(first.status, 'passed')
    writeRepoFile(repo, 'dirty.txt', 'uncommitted\n')
    const dirty = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
      ledgerEntry: {
        lastFullVerifiedHead: first.verifiedHead ?? '',
        lastFullVerified: ledgerPassAt(first.verifiedHead ?? '', { fullCommand: config.command }),
        lastPassed: ledgerPassAt(first.verifiedHead ?? '', { fullCommand: config.command }),
      },
    })
    assert.equal(dirty.status, 'dirty')
  })

  test('a HEAD move during an affected run re-plans for after.head and an unknown new path falls back to the full command', async () => {
    const { root, repo, marker, count } = await setupVerificationRepo()
    const flag = join(root, 'bump.flag')
    const fullCommand = recordingCommand(marker, 'F')
    const affectedCommand = bumpingCommand(marker, 'A', flag, 'src/unmapped.ts', 'export const unmapped = 1\n')
    const config = {
      command: fullCommand,
      timeoutMs: 20_000,
      affected: {
        command: affectedCommand,
        timeoutMs: 20_000,
        map: { 'src/a.ts': ['test/a.test.ts'] },
      },
    }
    const first = await verifyRequirementWorktree({ repo: 'repo-a', requirementPath: repo, config, git: realGit })
    assert.equal(first.status, 'passed', first.summary)
    const workspaceRoot = join(repo, '..')
    await recordVerificationLedgerPass({
      workspace: workspaceRoot, feature: 'demo', repo: 'repo-a', taskId: '01-first', result: first, fullCommand,
    })
    const ledger = await readVerificationLedger({ workspace: workspaceRoot, feature: 'demo' })

    const changed = commitRepoFile(repo, 'src/a.ts', 'export const a = 2\n', 'change mapped source')
    const moved = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
      ledgerEntry: ledger.ledger.repos['repo-a'],
    })
    const movedHead = runGit(repo, 'rev-parse', 'HEAD').trim()
    assert.notEqual(movedHead, changed, 'the verification command committed the concurrent change')
    assert.equal(moved.status, 'passed', moved.summary)
    assert.equal(moved.attempts, 2)
    assert.deepEqual(moved.headMoves, [{ from: changed, to: movedHead }])
    assert.equal(moved.headBefore, movedHead)
    assert.equal(moved.headAfter, movedHead)
    assert.equal(moved.verifiedHead, movedHead, 'the verdict records the HEAD that was actually judged')
    assert.equal(moved.verifiedCommit, movedHead)
    assert.equal(moved.selection?.verifiedHead, movedHead)
    assert.equal(moved.selection?.mode, 'full')
    assert.equal(moved.selection?.fallback, true)
    assert.match(moved.selection?.reason ?? '', /src\/unmapped\.ts/)
    assert.equal(moved.command, fullCommand)
    assert.equal(readFileSync(marker, 'utf8'), 'FAF',
      'the old affected run is discarded and the full command judges the new HEAD')
    assert.equal(count(), 3)

    const recorded = await recordVerificationLedgerPass({
      workspace: workspaceRoot,
      feature: 'demo',
      repo: 'repo-a',
      taskId: '02-moved',
      result: moved,
      fullCommand,
    })
    assert.equal(recorded?.head, movedHead)
    const after = await readVerificationLedger({ workspace: workspaceRoot, feature: 'demo' })
    assert.equal(after.ledger.repos['repo-a']?.lastFullVerifiedHead, movedHead)
    assert.equal(after.ledger.repos['repo-a']?.lastPassed?.head, movedHead)
  })

  test('a HEAD move re-selects the affected tests for the new HEAD instead of judging the old selection', async () => {
    const { root, repo, marker } = await setupVerificationRepo()
    const flag = join(root, 'bump.flag')
    writeRepoFile(repo, 'test/b.test.ts', '// test b\n')
    runGit(repo, 'add', '--', 'test/b.test.ts')
    runGit(repo, 'commit', '-m', 'add test b')
    const fullCommand = recordingCommand(marker, 'F')
    const affectedCommand = bumpingCommand(marker, 'A', flag, 'src/b.ts', 'export const b = 1\n')
    const config = {
      command: fullCommand,
      timeoutMs: 20_000,
      affected: {
        command: affectedCommand,
        timeoutMs: 20_000,
        map: { 'src/a.ts': ['test/a.test.ts'], 'src/b.ts': ['test/b.test.ts'] },
      },
    }
    const first = await verifyRequirementWorktree({ repo: 'repo-a', requirementPath: repo, config, git: realGit })
    assert.equal(first.status, 'passed', first.summary)
    const workspaceRoot = join(repo, '..')
    await recordVerificationLedgerPass({
      workspace: workspaceRoot, feature: 'demo', repo: 'repo-a', taskId: '01-first', result: first, fullCommand,
    })
    const ledger = await readVerificationLedger({ workspace: workspaceRoot, feature: 'demo' })

    const changed = commitRepoFile(repo, 'src/a.ts', 'export const a = 2\n', 'change mapped source')
    const moved = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
      ledgerEntry: ledger.ledger.repos['repo-a'],
    })
    const movedHead = runGit(repo, 'rev-parse', 'HEAD').trim()
    assert.notEqual(movedHead, changed)
    assert.equal(moved.status, 'passed', moved.summary)
    assert.equal(moved.attempts, 2)
    assert.equal(moved.verifiedHead, movedHead)
    assert.equal(moved.selection?.mode, 'affected')
    assert.deepEqual(moved.selection?.selectedTests, ['test/a.test.ts', 'test/b.test.ts'])
    assert.deepEqual(moved.selectedTests, ['test/a.test.ts', 'test/b.test.ts'])
    assert.match(moved.command ?? '', /'test\/a\.test\.ts'/)
    assert.match(moved.command ?? '', /'test\/b\.test\.ts'/)
    assert.deepEqual(moved.selection?.changedPaths, ['src/a.ts', 'src/b.ts'])
    assert.equal(readFileSync(marker, 'utf8'), 'FAA',
      'the requeued affected command runs the tests selected for the new HEAD')
  })

  test('a command with surrounding whitespace is trimmed in the ledger and still reuses the same-HEAD and docs-only pass', async () => {
    const { repo, marker, count } = await setupVerificationRepo()
    const raw = recordingCommand(marker, 'F')
    const config = { command: `  ${raw}  `, timeoutMs: 20_000 }
    const first = await verifyRequirementWorktree({ repo: 'repo-a', requirementPath: repo, config, git: realGit })
    assert.equal(first.status, 'passed', first.summary)
    assert.equal(first.command, raw)
    const workspaceRoot = join(repo, '..')
    const recorded = await recordVerificationLedgerPass({
      workspace: workspaceRoot,
      feature: 'demo',
      repo: 'repo-a',
      taskId: '01-first',
      result: first,
      fullCommand: config.command,
    })
    assert.equal(recorded?.fullCommand, raw)
    const ledger = await readVerificationLedger({ workspace: workspaceRoot, feature: 'demo' })
    assert.equal(ledger.ledger.repos['repo-a']?.lastPassed?.fullCommand, raw)

    const same = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
      ledgerEntry: ledger.ledger.repos['repo-a'],
    })
    assert.equal(same.status, 'passed', same.summary)
    assert.equal(same.selection?.mode, 'reused')
    assert.equal(same.selection?.reuseBasis, 'same-head')
    assert.equal(count(), 1, 'the padded command was reused without running again')

    commitRepoFile(repo, 'docs/guide.md', '# Guide\nmore docs\n', 'docs update')
    const docs = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
      ledgerEntry: ledger.ledger.repos['repo-a'],
    })
    assert.equal(docs.status, 'passed', docs.summary)
    assert.equal(docs.selection?.mode, 'reused')
    assert.equal(docs.selection?.reuseBasis, 'docs-only')
    assert.equal(count(), 1)
  })

  test('renaming a source file into docs/ cannot reuse the docs-only pass; an unmapped old path runs the full command', async () => {
    const { repo, marker, count } = await setupVerificationRepo()
    const fullCommand = recordingCommand(marker, 'F')
    const config = {
      command: fullCommand,
      timeoutMs: 20_000,
      affected: {
        command: recordingCommand(marker, 'A', '{tests}'),
        timeoutMs: 20_000,
        map: { 'src/a.ts': ['test/a.test.ts'] },
      },
    }
    const first = await verifyRequirementWorktree({ repo: 'repo-a', requirementPath: repo, config, git: realGit })
    assert.equal(first.status, 'passed', first.summary)
    const workspaceRoot = join(repo, '..')
    await recordVerificationLedgerPass({
      workspace: workspaceRoot, feature: 'demo', repo: 'repo-a', taskId: '01-first', result: first, fullCommand,
    })
    const ledger = await readVerificationLedger({ workspace: workspaceRoot, feature: 'demo' })

    // A pure rename: git reports it with rename detection as docs/a.md only,
    // but the diff must also list the deleted src/a.ts so it cannot be reused
    // as a docs-only change. The old source path is mapped -> affected tests.
    runGit(repo, 'mv', 'src/a.ts', 'docs/a.md')
    runGit(repo, 'commit', '-m', 'rename source into docs')
    const renamed = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
      ledgerEntry: ledger.ledger.repos['repo-a'],
    })
    assert.equal(renamed.status, 'passed', renamed.summary)
    assert.notEqual(renamed.selection?.reuseBasis, 'docs-only')
    assert.equal(renamed.selection?.mode, 'affected')
    assert.deepEqual(renamed.selection?.changedPaths, ['docs/a.md', 'src/a.ts'])
    assert.deepEqual(renamed.selectedTests, ['test/a.test.ts'])
    assert.equal(count(), 2, 'the mapped affected command ran instead of a docs-only reuse')

    // The old source path is not in the mapping -> undecidable -> full command.
    runGit(repo, 'mv', 'src/other.ts', 'docs/other.md')
    runGit(repo, 'commit', '-m', 'rename unmapped source into docs')
    const unknown = await verifyRequirementWorktree({
      repo: 'repo-a',
      requirementPath: repo,
      config,
      git: realGit,
      ledgerEntry: ledger.ledger.repos['repo-a'],
    })
    assert.equal(unknown.status, 'passed', unknown.summary)
    assert.notEqual(unknown.selection?.reuseBasis, 'docs-only')
    assert.equal(unknown.selection?.mode, 'full')
    assert.equal(unknown.selection?.fallback, true)
    assert.ok(unknown.selection?.changedPaths?.includes('src/other.ts'))
    assert.equal(count(), 3, 'the full command ran for the unmapped renamed source')
  })
})
