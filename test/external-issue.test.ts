import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderExternalIssueDraft } from '../src/external-issue.js'
import {
  formatExternalReference,
  normalizeTicketExternalReference,
  parseExternalReferenceLine,
  parseTicketContent,
  renderBugTicket,
  upsertExternalReference,
} from '../src/task-tickets.js'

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

**Worker:** secret-worker-detail
**Reports:** 1:done
`

test('renders only the whitelisted bug fields into the external issue', () => {
  const draft = renderExternalIssueDraft({
    id: 'demo/02',
    title: 'Save button loses input',
    phenomenon: 'The save button clears the form.',
    reproduction: '1) open the form 2) type a value 3) press Save',
    expected: 'The value is saved.',
    actual: 'The form clears.',
    originatingTask: 'demo/01',
  })
  assert.equal(draft.title, 'Save button loses input')
  assert.match(draft.body, /^# Save button loses input$/m)
  assert.match(draft.body, /^\*\*Phenomenon:\*\* The save button clears the form\.$/m)
  assert.match(draft.body, /^\*\*Reproduction:\*\* 1\) open the form 2\) type a value 3\) press Save$/m)
  assert.match(draft.body, /^\*\*Expected:\*\* The value is saved\.$/m)
  assert.match(draft.body, /^\*\*Actual:\*\* The form clears\.$/m)
  assert.match(draft.body, /^\*\*Originating Task:\*\* demo\/01$/m)
  assert.match(draft.body, /local bug ticket `demo\/02`/)
  assert.equal(draft.body.includes('secret-worker-detail'), false)
  assert.equal(draft.body.includes('## Executions'), false)
})

test('redacts a credential accidentally pasted into a ticket field', () => {
  const draft = renderExternalIssueDraft({
    id: 'demo/02',
    title: 'Token leak ghp_super-secret-token',
    phenomenon: 'I used ghp_super-secret-token in the command.',
  }, 'ghp_super-secret-token')
  assert.equal(draft.title.includes('ghp_super-secret-token'), false)
  assert.equal(draft.body.includes('ghp_super-secret-token'), false)
  assert.match(draft.body, /\[redacted\]/)
})

test('parses every External entry in a ticket head', () => {
  const content = `${bugTicket
    .replace('**Kind:** bug', '**Kind:** bug\n**External:** gitee:acme/widgets#42 https://gitee.com/acme/widgets/issues/42')
    .replace('**Regression of:** demo/01', '**Regression of:** demo/01\n**External:** github:acme/widgets#9 https://github.com/acme/widgets/issues/9')}`
  const parsed = parseTicketContent(content, '02-save-button.md')
  assert.equal(parsed.externals.length, 2)
  assert.deepEqual(parsed.externals[0], {
    platform: 'gitee',
    ownerRepo: 'acme/widgets',
    number: '42',
    url: 'https://gitee.com/acme/widgets/issues/42',
  })
  assert.equal(parsed.externals[1].platform, 'github')
  assert.equal(parsed.externals[1].number, '9')
})

test('parses the bug report fields needed for the external issue body', () => {
  const parsed = parseTicketContent(bugTicket, '02-save-button.md')
  assert.equal(parsed.phenomenon, 'The save button clears the form.')
  assert.equal(parsed.reproduction, '1) open the form 2) type a value 3) press Save')
  assert.equal(parsed.expected, 'The value is saved.')
  assert.equal(parsed.actual, 'The form clears.')
  assert.equal(parsed.originatingTask, 'demo/01')
})

test('ignores malformed External lines instead of breaking ticket parsing', () => {
  assert.equal(parseExternalReferenceLine('**External:** gitee:acme/widgets#x https://gitee.com/a/b/issues/x'), undefined)
  assert.equal(parseExternalReferenceLine('**External:** bitbucket:acme/widgets#1 https://bitbucket.org/a/b/issues/1'), undefined)
  assert.equal(parseExternalReferenceLine('**External:** gitee:acme/widgets#1 ftp://gitee.com/a/b/issues/1'), undefined)
  assert.equal(parseExternalReferenceLine('**External:** gitee:acme/widgets#01 https://gitee.com/a/b/issues/1')?.number, '1')
})

test('normalizes a valid external reference and rejects an invalid one', () => {
  assert.deepEqual(
    normalizeTicketExternalReference({
      platform: 'gitee',
      ownerRepo: 'acme/widgets',
      number: '007',
      url: 'https://gitee.com/acme/widgets/issues/7',
    }),
    {
      platform: 'gitee',
      ownerRepo: 'acme/widgets',
      number: '7',
      url: 'https://gitee.com/acme/widgets/issues/7',
    },
  )
  assert.equal(normalizeTicketExternalReference({
    platform: 'gitee',
    ownerRepo: 'acme',
    number: '1',
    url: 'https://gitee.com/acme',
  }), undefined)
})

test('writes one External line into the ticket head and is idempotent', () => {
  const reference = {
    platform: 'gitee' as const,
    ownerRepo: 'acme/widgets',
    number: '42',
    url: 'https://gitee.com/acme/widgets/issues/42',
  }
  const first = upsertExternalReference(renderBugTicket({
    number: '02',
    title: 'Save button loses input',
    phenomenon: 'The save button clears the form.',
    reproduction: '1) open the form 2) press Save',
    expected: 'The value is saved.',
    actual: 'The form clears.',
    regressionOf: 'demo/01',
    originatingTask: 'demo/01',
  }), reference)
  assert.equal(first.changed, true)
  assert.match(first.content, /^\*\*External:\*\* gitee:acme\/widgets#42 https:\/\/gitee\.com\/acme\/widgets\/issues\/42$/m)
  const second = upsertExternalReference(first.content, reference)
  assert.equal(second.changed, false)
  assert.equal(second.content, first.content)

  const reparsed = parseTicketContent(first.content)
  assert.equal(reparsed.externals.length, 1)
  assert.equal(reparsed.externals[0].number, '42')
})

test('keeps multiple External entries for different repositories', () => {
  const gitee = {
    platform: 'gitee' as const,
    ownerRepo: 'acme/widgets',
    number: '42',
    url: 'https://gitee.com/acme/widgets/issues/42',
  }
  const github = {
    platform: 'github' as const,
    ownerRepo: 'acme/widgets',
    number: '9',
    url: 'https://github.com/acme/widgets/issues/9',
  }
  const first = upsertExternalReference(bugTicket, gitee)
  const second = upsertExternalReference(first.content, github)
  const parsed = parseTicketContent(second.content)
  assert.equal(parsed.externals.length, 2)
  assert.equal(parsed.externals.some(entry => entry.platform === 'gitee'), true)
  assert.equal(parsed.externals.some(entry => entry.platform === 'github'), true)
})

test('replaces the recorded URL for the same platform, repository, and number', () => {
  const base = upsertExternalReference(bugTicket, {
    platform: 'gitee',
    ownerRepo: 'acme/widgets',
    number: '42',
    url: 'https://gitee.com/acme/widgets/issues/42',
  }).content
  const updated = upsertExternalReference(base, {
    platform: 'gitee',
    ownerRepo: 'acme/widgets',
    number: '42',
    url: 'https://gitee.com/acme/widgets/issues/42#note',
  })
  assert.equal(updated.changed, true)
  assert.equal(updated.content.includes('issues/42#note'), true)
  assert.equal(parseTicketContent(updated.content).externals.length, 1)
})

test('formats the exact External field recorded by the push', () => {
  assert.equal(formatExternalReference({
    platform: 'gitlab',
    ownerRepo: 'group/sub/project',
    number: '3',
    url: 'https://gitlab.com/group/sub/project/-/issues/3',
  }), '**External:** gitlab:group/sub/project#3 https://gitlab.com/group/sub/project/-/issues/3')
})
