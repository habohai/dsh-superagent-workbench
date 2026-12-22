#!/usr/bin/env node
/**
 * One-off backfill for `cause` on the repair-request ledger.
 *
 * The five legal causes live in `src/cause-attribution.ts`; this script is the
 * deliberately conservative matcher that fills the *existing* rows. It only
 * proposes a cause when the phenomenon text points at exactly one category.
 * Zero matches or matches in two different categories stay empty ("unclassified
 * is better than misclassified"), and a row that already carries a legal cause
 * is never rewritten.
 *
 * Usage:
 *   node scripts/backfill-repair-cause.mjs                 # same as --dry-run
 *   node scripts/backfill-repair-cause.mjs --dry-run       # print proposals, write nothing
 *   node scripts/backfill-repair-cause.mjs --apply         # write proposals, print distribution
 *   node scripts/backfill-repair-cause.mjs --file <ledger> # use an explicit ledger path
 *   node scripts/backfill-repair-cause.mjs --json          # machine-readable report
 *
 * With no `--file`, the ledger is
 * `$DSH_HOME/data/dsh-superagent-workbench/repair-requests.json`, falling back
 * to `~/.dsh/data/dsh-superagent-workbench/repair-requests.json`.
 *
 * Exit codes: 0 success, 1 unreadable / unsupported ledger or write failure,
 * 2 bad usage.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const CAUSES = ['environment', 'definition', 'code', 'race', 'other']

/**
 * Conservative text rules. A row is only proposed when exactly one category
 * matches; "other" is never inferred (it is the human fallback, not a guess).
 */
const RULES = [
  {
    cause: 'environment',
    patterns: [
      /dirty (?:working|work)[ -]?(?:tree|copy)/iu,
      /uncommitted|untracked/iu,
      /network|offline|dns|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT/iu,
      /\btime[ -]?out\b|timed out/iu,
      /no space|disk full|out of memory|\boom\b|machine load|high load/iu,
      /脏工作区|未提交|未跟踪|网络|超时|磁盘|内存|负载/iu,
    ],
  },
  {
    cause: 'definition',
    patterns: [
      /acceptance (?:criteria )?(?:is |are |was |were )?(?:ambiguous|unclear|missing|contradict\w*)/iu,
      /(?:ticket|spec|requirement) .{0,40}(?:ambiguous|unclear|missing|contradict\w*)/iu,
      /(?:ambiguous|unclear|missing|contradict\w*) .{0,30}(?:acceptance|ticket|spec|requirement)/iu,
      /write scope|out of scope|wrong scope/iu,
      /票面|验收(?:含糊|不清|缺失|矛盾|标准)|写范围|口径|自相矛盾|需求矛盾/iu,
    ],
  },
  {
    cause: 'code',
    patterns: [
      /regression/iu,
      /real bug|actual bug|\bbug\b/iu,
      /crash|panic|broken|failing test|test failure|assertion failed/iu,
      /真 bug|回归|报错|崩溃|断言失败/iu,
    ],
  },
  {
    cause: 'race',
    patterns: [
      /\brace condition\b|\brace\b/iu,
      /another (?:session|agent|worker|feature|person)/iu,
      /dev (?:moved|advanced)|moved .{0,20}\bdev\b|force[- ]?push/iu,
      /concurrent|simultaneous/iu,
      /竞态|并发|别人(?:动|改)了|HEAD 移动/iu,
    ],
  },
]

function usage() {
  return [
    'Usage: node scripts/backfill-repair-cause.mjs [--dry-run | --apply] [--file <ledger>] [--json]',
    '',
    '  --dry-run  print the proposals and leave every file untouched (default).',
    '  --apply    write the confident proposals, then print the cause distribution.',
    '  --file     ledger path; defaults to $DSH_HOME/data/dsh-superagent-workbench/repair-requests.json.',
    '  --json     print one machine-readable JSON report instead of the human summary.',
  ].join('\n')
}

function parseArgs(argv) {
  const options = { mode: 'dry-run', file: '', json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dry-run') options.mode = 'dry-run'
    else if (arg === '--apply') options.mode = 'apply'
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--file') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new Error('--file requires a path')
      }
      options.file = value
      index += 1
    } else if (arg.startsWith('--file=')) {
      options.file = arg.slice('--file='.length)
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`)
    }
  }
  if (options.file.trim() === '' && options.file !== '') {
    throw new Error('--file requires a non-empty path')
  }
  return options
}

function defaultLedgerPath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'data', 'dsh-superagent-workbench', 'repair-requests.json')
}

function isLegalCause(value) {
  return typeof value === 'string' && CAUSES.includes(value.trim())
}

function firstLine(value, limit = 110) {
  const text = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

/**
 * Propose a cause from the phenomenon text.
 * @param {string} phenomenon
 * @returns {{ cause: string, reason: string }}
 */
function proposeCause(phenomenon) {
  const text = typeof phenomenon === 'string' ? phenomenon.trim() : ''
  if (text === '') return { cause: '', reason: 'empty phenomenon' }
  const matched = []
  for (const rule of RULES) {
    if (rule.patterns.some(pattern => pattern.test(text))) matched.push(rule.cause)
  }
  if (matched.length === 0) return { cause: '', reason: 'no confident match' }
  if (matched.length > 1) return { cause: '', reason: `ambiguous: ${matched.join(', ')}` }
  return { cause: matched[0], reason: `matched ${matched[0]} wording` }
}

function assertLedger(value, file) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${file} is not a JSON object`)
  }
  if (value.version !== 1) {
    throw new Error(`${file} has unsupported version ${JSON.stringify(value.version)} (expected 1)`)
  }
  if (value.requests === null || typeof value.requests !== 'object' || Array.isArray(value.requests)) {
    throw new Error(`${file} has no requests record`)
  }
  for (const [id, request] of Object.entries(value.requests)) {
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      throw new Error(`${file} request ${id} is not an object`)
    }
  }
}

function distributionOf(requests) {
  const counts = Object.fromEntries(CAUSES.map(cause => [cause, 0]))
  let unclassified = 0
  let invalid = 0
  for (const request of Object.values(requests)) {
    const cause = request?.cause
    if (isLegalCause(cause)) counts[cause.trim()] += 1
    else if (cause === undefined || cause === '') unclassified += 1
    else invalid += 1
  }
  return { counts, unclassified, invalid }
}

function formatDistribution(distribution) {
  const present = CAUSES
    .filter(cause => distribution.counts[cause] > 0)
    .map(cause => `${cause}=${distribution.counts[cause]}`)
  const classified = CAUSES.reduce((sum, cause) => sum + distribution.counts[cause], 0)
  return `${present.length === 0 ? 'none' : present.join(', ')} `
    + `(${classified} classified, ${distribution.unclassified} unclassified`
    + (distribution.invalid > 0 ? `, ${distribution.invalid} invalid` : '')
    + ')'
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${usage()}\n`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }
  const file = options.file === '' ? defaultLedgerPath() : resolve(options.file)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    process.stderr.write(`cannot read repair-request ledger ${file}: ${error.message}\n`)
    process.exitCode = 1
    return
  }
  let ledger
  try {
    ledger = JSON.parse(raw)
    assertLedger(ledger, file)
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
    return
  }

  const proposals = []
  const already = []
  const unclassified = []
  const invalids = []
  const updates = []
  for (const [id, request] of Object.entries(ledger.requests)) {
    const current = request.cause
    if (isLegalCause(current)) {
      already.push({ id, cause: current.trim(), phenomenon: firstLine(request.phenomenon) })
      continue
    }
    if (current !== undefined && current !== '') {
      invalids.push({ id, cause: String(current), phenomenon: firstLine(request.phenomenon) })
      continue
    }
    const proposal = proposeCause(request.phenomenon)
    const row = {
      id,
      cause: proposal.cause,
      reason: proposal.reason,
      phenomenon: firstLine(request.phenomenon),
    }
    if (proposal.cause === '') {
      unclassified.push(row)
      continue
    }
    proposals.push(row)
    updates.push(row)
  }

  let written = false
  if (options.mode === 'apply' && updates.length > 0) {
    for (const update of updates) ledger.requests[update.id].cause = update.cause
    const body = `${JSON.stringify(ledger, null, 2)}\n`
    try {
      await mkdir(dirname(file), { recursive: true })
      const temporary = `${file}.${process.pid}.${Date.now()}.backfill.tmp`
      await writeFile(temporary, body, 'utf8')
      await rename(temporary, file)
      written = true
    } catch (error) {
      process.stderr.write(`cannot write repair-request ledger ${file}: ${error.message}\n`)
      process.exitCode = 1
      return
    }
  }

  const distribution = distributionOf(ledger.requests)
  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      mode: options.mode,
      file,
      written,
      proposals,
      alreadyClassified: already,
      unclassified,
      invalid: invalids,
      distribution,
    }, null, 2)}\n`)
    return
  }

  const lines = [
    `repair-cause backfill — ${options.mode === 'apply' ? 'apply' : 'dry run'}`,
    `ledger: ${file}`,
    `${Object.keys(ledger.requests).length} request(s): `
      + `${proposals.length} ${options.mode === 'apply' ? 'updated' : 'to classify'}, `
      + `${already.length} already classified, ${unclassified.length} uncertain (left empty), `
      + `${invalids.length} invalid (left unchanged)`,
  ]
  for (const proposal of proposals) {
    lines.push(`  [${options.mode === 'apply' ? 'write' : 'propose'}] ${proposal.id} -> ${proposal.cause}  ${proposal.phenomenon}`)
  }
  for (const keep of unclassified) {
    lines.push(`  [keep]    ${keep.id} -> (empty)  ${keep.reason}  ${keep.phenomenon}`)
  }
  for (const invalid of invalids) {
    lines.push(`  [invalid] ${invalid.id} -> ${JSON.stringify(invalid.cause)} left unchanged  ${invalid.phenomenon}`)
  }
  if (options.mode === 'apply') {
    lines.push(written
      ? `applied: ${proposals.length} request(s) updated.`
      : 'applied: nothing to write; the ledger was not touched.')
    lines.push(`distribution: ${formatDistribution(distribution)}`)
  } else {
    lines.push(`dry run: nothing was written. ${proposals.length} proposal(s); the rest stay unclassified.`)
  }
  process.stdout.write(`${lines.join('\n')}\n`)
}

await main()
