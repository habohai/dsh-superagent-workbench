import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import {
  DEFAULT_EXECUTION_STATE,
  EXECUTION_STATES,
  TICKET_LINE_BUDGET,
  appendExecutionReport,
  bugTextSimilarity,
  isBugKind,
  isNoRegression,
  measureTextSize,
  normalizeTicketKind,
  parseDocsDomains,
  parseRegressionReference,
  parseTicketContent,
  parseVerifyDirectiveLine,
  renderBugTicket,
  ticketBudgetOverrun,
  ticketSlug,
} from '../src/task-tickets.js'

const legacyTicket = `# 01: Legacy task

**What to build:** Keep legacy content intact.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Preserve this checklist item
`

const bugTicket = `# 02: Save button loses input

**What to build:** Fix the reported bug: Save button loses input

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Kind:** bug
**Regression of:** demo/01

## Bug report

**Phenomenon:** The save button clears the form.
**Reproduction:** 1) open the form 2) type a value 3) press Save
**Expected:** The value is saved.
**Actual:** The form clears.
**Originating Task:** demo/01
`

test('a ticket without Kind still parses as a normal Task', () => {
  const parsed = parseTicketContent(legacyTicket, '01-legacy.md')
  assert.equal(parsed.title, 'Legacy task')
  assert.equal(parsed.kind, undefined)
  assert.equal(parsed.regressionOf, undefined)
  assert.equal(parsed.phenomenon, undefined)
  assert.equal(parsed.discoverySource, undefined)
  assert.equal(parsed.triageStatus, 'ready-for-agent')
  assert.equal(isBugKind(parsed.kind), false)
})

test('the mandatory Docs domain line is parsed into the six known domains only', () => {
  const parsed = parseTicketContent(
    '# 03: Docs ticket\n\n**Docs domain:** tasks, client\n\n**Blocked by:** None\n',
    '03-docs.md',
  )
  assert.deepEqual(parsed.docsDomain, ['tasks', 'client'])
  assert.deepEqual(parseDocsDomains('TASKS、portfolio / verify，repos;client'), [
    'tasks',
    'portfolio',
    'verify',
    'repos',
    'client',
  ])
  assert.deepEqual(parseDocsDomains('tasks, tasks'), ['tasks'], 'duplicates collapse')
  assert.deepEqual(parseDocsDomains('not-a-domain'), [], 'an unknown value is not guessed')
  assert.equal(
    parseTicketContent('# 04: No line\n\n**Blocked by:** None\n', '04-none.md').docsDomain,
    undefined,
  )
})

test('a bug ticket parses Kind, Regression of, and the recorded report fields', () => {
  const parsed = parseTicketContent(bugTicket, '02-save-button.md')
  assert.equal(parsed.title, 'Save button loses input')
  assert.equal(parsed.kind, 'bug')
  assert.equal(parsed.regressionOf, 'demo/01')
  assert.equal(parsed.phenomenon, 'The save button clears the form.')
  assert.equal(parsed.discoverySource, undefined)
  assert.equal(parsed.triageStatus, 'ready-for-agent')
  assert.equal(parsed.blockedBy, 'None (can start immediately)')
  assert.equal(isBugKind(parsed.kind), true)
  assert.equal(normalizeTicketKind(' BUG '), 'bug')
  assert.equal(normalizeTicketKind(''), undefined)
})

test('Regression of accepts a qualified id or a bare number and rejects prose', () => {
  assert.deepEqual(parseRegressionReference('demo/01', 'demo'), {
    feature: 'demo', number: '01', id: 'demo/01',
  })
  assert.deepEqual(parseRegressionReference('other/7', 'demo'), {
    feature: 'other', number: '7', id: 'other/7',
  })
  assert.deepEqual(parseRegressionReference('#03', 'demo'), {
    feature: 'demo', number: '03', id: 'demo/03',
  })
  assert.equal(parseRegressionReference('when the save button broke', 'demo'), undefined)
  assert.equal(isNoRegression('无'), true)
  assert.equal(isNoRegression('None'), true)
  assert.equal(isNoRegression('n/a'), true)
  assert.equal(isNoRegression('无（用户反馈）'), true)
  assert.equal(isNoRegression('demo/01'), false)
  assert.equal(isNoRegression(''), false)
})

test('ticketSlug keeps a stable usable name for English and Chinese titles', () => {
  assert.equal(ticketSlug('Save button loses input'), 'save-button-loses-input')
  assert.equal(ticketSlug('保存按钮丢失输入'), '保存按钮丢失输入')
  assert.equal(ticketSlug('!!!'), 'bug')
})

test('draft is a known execution state and the default for a ticket without an Execution field', () => {
  assert.equal(EXECUTION_STATES[0], 'draft')
  assert.equal(DEFAULT_EXECUTION_STATE, 'draft')
  assert.equal(parseTicketContent(legacyTicket, '01-legacy.md').execution, undefined,
    'the reader keeps the missing field absent instead of inventing a stored value')
  const appended = appendExecutionReport(legacyTicket, {
    status: 'blocked',
    worker: 'worker-1',
    summary: 'Blocked on a human.',
    time: '2026-12-20T00:00:00.000Z',
  })
  assert.match(appended.content, /^\*\*Execution:\*\* draft$/m,
    'writing a Report to a ticket without Execution records the draft default, not pending')
  assert.equal(parseTicketContent(appended.content, '01-legacy.md').execution, 'draft')
})

test('renderBugTicket writes a draft ticket with the full bug body', () => {
  const content = renderBugTicket({
    number: '02',
    title: 'Save button loses input',
    phenomenon: 'The save button clears the form.',
    reproduction: '1) open the form 2) type a value 3) press Save',
    expected: 'The value is saved.',
    actual: 'The form clears.',
    regressionOf: 'demo/01',
    originatingTask: 'demo/01',
  })
  assert.match(content, /^# 02: Save button loses input$/m)
  assert.match(content, /^\*\*Status:\*\* ready-for-agent$/m)
  assert.match(content, /^\*\*Blocked by:\*\* None \(can start immediately\)$/m)
  assert.match(content, /^\*\*Kind:\*\* bug$/m)
  assert.match(content, /^\*\*Regression of:\*\* demo\/01$/m)
  assert.match(content, /^\*\*Phenomenon:\*\* The save button clears the form\.$/m)
  assert.match(content, /^\*\*Reproduction:\*\* 1\) open the form 2\) type a value 3\) press Save$/m)
  assert.match(content, /^\*\*Expected:\*\* The value is saved\.$/m)
  assert.match(content, /^\*\*Actual:\*\* The form clears\.$/m)
  assert.match(content, /^\*\*Originating Task:\*\* demo\/01$/m)
  assert.equal(content.includes('Discovery source'), false)
  assert.match(content, /- \[ \] Verify the fix with the reproduction steps/)

  const parsed = parseTicketContent(content, '02-save-button.md')
  assert.equal(parsed.kind, 'bug')
  assert.equal(parsed.regressionOf, 'demo/01')
  assert.equal(parsed.phenomenon, 'The save button clears the form.')
  assert.equal(parsed.execution, undefined,
    'a new bug ticket has no Execution field, so the Task operations read it as draft')
})

test('renderBugTicket records the discovery source for an untraceable origin', () => {
  const content = renderBugTicket({
    number: '03',
    title: 'Intermittent 502',
    phenomenon: 'The endpoint sometimes returns 502.',
    reproduction: 'Retry the request a few times.',
    expected: 'HTTP 200.',
    actual: 'HTTP 502.',
    regressionOf: '无',
    originatingTask: '无',
    discoverySource: 'User report on 2026-12-17 after the latest deploy.',
  })
  assert.match(content, /^\*\*Regression of:\*\* 无$/m)
  assert.match(content, /^\*\*Discovery source:\*\* User report on 2026-12-17 after the latest deploy\.$/m)
  assert.match(content, /^\*\*Originating Task:\*\* 无$/m)
  assert.equal(parseTicketContent(content, '03-502.md').discoverySource,
    'User report on 2026-12-17 after the latest deploy.')
})

test('bugTextSimilarity ranks related text above unrelated text in both languages', () => {
  assert.equal(bugTextSimilarity('Save button loses input', 'Save button loses input'), 1)
  assert.equal(bugTextSimilarity('save button', 'network timeout'), 0)
  assert.ok(bugTextSimilarity('保存按钮点击无响应', '点击按钮没有响应') >= 0.25)
  assert.ok(bugTextSimilarity('Save button clears the form', 'Save button loses data') > 0.1)
})


test('parses the explicit **Verify:** skip directive together with its stated reason', () => {
  assert.deepEqual(parseVerifyDirectiveLine('**Verify:** skip — docs-only change'), {
    skip: true,
    reason: 'docs-only change',
  })
  assert.deepEqual(parseVerifyDirectiveLine('**Verify:** skip (no test surface changed)'), {
    skip: true,
    reason: '(no test surface changed)',
  })
  assert.deepEqual(parseVerifyDirectiveLine('**Verify:** skip'), { skip: true })
  assert.equal(parseVerifyDirectiveLine('**Verify:** yes'), undefined)
  assert.equal(parseVerifyDirectiveLine('- [ ] Verify the fix'), undefined)

  const ticket = parseTicketContent(`# 01: Docs

**What to build:** Update docs.

**Blocked by:** None

**Status:** ready-for-agent

**Verify:** skip — docs-only change

## Executions

### Execution 1

- **Status:** done
- **Worker:** none
- **Verification:**
  - **Verify:** skip — not a ticket directive
`, '01-docs.md')
  assert.deepEqual(ticket.verify, { skip: true, reason: 'docs-only change' })

  const multiline = parseTicketContent(`# 01: Docs

**What to build:** Update docs.

**Blocked by:** None

**Status:** ready-for-agent

**Verify:** skip
**Reason:** docs-only change
`, '01-docs.md')
  assert.deepEqual(multiline.verify, { skip: true, reason: 'docs-only change' })
})

test('a ticket of exactly 60 lines is within budget; one line more is flagged with number and count', () => {
  const ticketLines = (count: number) => `${Array.from(
    { length: count },
    (_, index) => `line ${index + 1}`,
  ).join('\n')}\n`

  assert.equal(TICKET_LINE_BUDGET, 60)
  assert.equal(ticketBudgetOverrun('07', ticketLines(60)), undefined, 'the boundary is strict')
  assert.deepEqual(ticketBudgetOverrun('07', ticketLines(61)), {
    number: '07',
    lines: 61,
    budgetLines: 60,
    excessLines: 1,
  })
  assert.equal(
    ticketBudgetOverrun('09', ticketLines(220))?.excessLines,
    160,
    'the flag gives the exact excess, not only a boolean',
  )
})

test('ticket size counts a trailing newline as a terminator and multibyte text as bytes', () => {
  const chinese = '中文票面的一行\n'.repeat(10)
  const size = measureTextSize(chinese)
  assert.equal(size.lines, 10, 'a trailing newline does not add an empty line')
  assert.equal(size.bytes, Buffer.byteLength(chinese, 'utf8'))
  assert.ok(size.bytes > chinese.length, 'Chinese characters are measured in UTF-8 bytes')

  const parsed = parseTicketContent('# 05: 中文\n\n**What to build:** 中文内容。\n', '05-cn.md')
  assert.deepEqual(parsed.size, measureTextSize('# 05: 中文\n\n**What to build:** 中文内容。\n'))
})
