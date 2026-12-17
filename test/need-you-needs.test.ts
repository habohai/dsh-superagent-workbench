import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  appendExecutionReport,
  normalizeReportNeeds,
  parseTicketContent,
} from '../src/task-tickets.js'
import { WORKER_REPORT_JSON_SCHEMA, validateWorkerReport } from '../src/worker-report.js'

const ticket = `# 01: Needs review

**What to build:** Ship the widget.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** review
**Worker:** none
**Reports:** none

## Executions

<!-- Execution reports append below this line. -->
`

const report = {
  status: 'done',
  worker: 'worker-1',
  verification: ['pnpm test passed'],
  time: '2026-12-17T00:00:00.000Z',
}

test('a Report with structured needs persists them in the execution entry and round-trips', () => {
  const appended = appendExecutionReport(ticket, { ...report, needs: ['review'] })
  assert.equal(appended.changed, true)
  assert.deepEqual(appended.entry.needs, ['review'])
  assert.match(appended.content, /^- \*\*Needs:\*\* review$/m)

  const parsed = parseTicketContent(appended.content)
  assert.deepEqual(parsed.executionEntries[0]?.needs, ['review'])
})

test('a Report without needs writes no Needs line and old tickets still parse', () => {
  const appended = appendExecutionReport(ticket, report)
  assert.equal(appended.content.includes('**Needs:**'), false)
  assert.equal(parseTicketContent(appended.content).executionEntries[0]?.needs, undefined)
  // Old tickets with no needs at all still parse exactly as before.
  assert.deepEqual(parseTicketContent(ticket).executionEntries, [])
})

test('needs are part of Report identity: the same needs are idempotent, different needs append', () => {
  const once = appendExecutionReport(ticket, { ...report, needs: ['review'] })
  const twice = appendExecutionReport(once.content, { ...report, needs: ['review'] })
  assert.equal(twice.changed, false)
  assert.equal(parseTicketContent(twice.content).executionEntries.length, 1)

  const other = appendExecutionReport(once.content, { ...report, needs: ['blocked'] })
  assert.equal(other.changed, true)
  const entries = parseTicketContent(other.content).executionEntries
  assert.equal(entries.length, 2)
  assert.deepEqual(entries.map(entry => entry.needs), [['review'], ['blocked']])
})

test('normalizeReportNeeds accepts the three values, deduplicates them, and rejects others', () => {
  assert.deepEqual(normalizeReportNeeds(['answer', 'review', 'answer']), {
    ok: true,
    needs: ['answer', 'review'],
  })
  assert.deepEqual(normalizeReportNeeds(undefined), { ok: true, needs: [] })
  const bad = normalizeReportNeeds(['review', 'later'])
  assert.equal(bad.ok, false)
  if (!bad.ok) assert.match(bad.reason, /must be one of answer, review, blocked/)
  assert.equal(normalizeReportNeeds('review').ok, false)
})

test('the Worker Report schema carries optional needs and validates consistent combinations', () => {
  const properties = WORKER_REPORT_JSON_SCHEMA.properties as Record<string, { items?: { enum?: string[] } }>
  assert.deepEqual(properties.needs?.items?.enum, ['answer', 'review', 'blocked'])
  assert.equal((WORKER_REPORT_JSON_SCHEMA.required as string[]).includes('needs'), false)

  const valid = validateWorkerReport({
    status: 'done',
    artifacts: [],
    verification: ['pnpm test passed'],
    unresolved: [],
    continuation: '',
    needs: ['review'],
  })
  assert.equal(valid.ok, true)
  if (valid.ok) assert.deepEqual(valid.report.needs, ['review'])

  const conflict = validateWorkerReport({
    status: 'done',
    artifacts: [],
    verification: ['pnpm test passed'],
    unresolved: [],
    continuation: '',
    needs: ['blocked'],
  })
  assert.equal(conflict.ok, false)
  if (!conflict.ok) assert.match(conflict.reason, /conflicts with Report status "done"/)

  const invalid = validateWorkerReport({
    status: 'done',
    artifacts: [],
    verification: ['pnpm test passed'],
    unresolved: [],
    continuation: '',
    needs: ['later'],
  })
  assert.equal(invalid.ok, false)
  if (!invalid.ok) assert.match(invalid.reason, /needs\[0\] must be one of/)
})

test('worker report needs map per status and needless Reports remain valid', () => {
  const cases = [
    ['needs-decision', 'answer'],
    ['blocked', 'blocked'],
    ['failed', 'blocked'],
  ] as const
  for (const [status, need] of cases) {
    const result = validateWorkerReport({
      status,
      artifacts: [],
      verification: [],
      unresolved: [],
      continuation: 'state the reason',
      needs: [need],
    })
    assert.equal(result.ok, true, `${status} with ${need}`)
  }
  const noNeeds = validateWorkerReport({
    status: 'done',
    artifacts: [],
    verification: ['evidence'],
    unresolved: [],
    continuation: '',
  })
  assert.equal(noNeeds.ok, true)
  if (noNeeds.ok) assert.equal(noNeeds.report.needs, undefined)
})
