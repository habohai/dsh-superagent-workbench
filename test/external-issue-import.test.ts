import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  IssueReferenceError,
  IssueVerdictError,
  assertVerdictNotRestatement,
  canonicalIssueUrl,
  issueApprovalToken,
  normalizeIssueVerdict,
  parseIssueComments,
  parseIssuePayload,
  parseIssueReference,
  parseWontfixRecord,
  renderWontfixRecord,
  truncateIssueBody,
  wontfixFileName,
} from '../src/external-issue-import.js'
import type { ResolvedIssueReference } from '../src/external-issue-import.js'
import type { TrackerRemote } from '../src/issue-tracker.js'

const giteeRemote: TrackerRemote = {
  platform: 'gitee',
  host: 'gitee.com',
  owner: 'acme',
  repo: 'widgets',
  ownerRepo: 'acme/widgets',
  remoteUrl: 'git@gitee.com:acme/widgets.git',
  apiBase: 'https://gitee.com/api/v5',
}

test('parses Gitee, GitHub, and GitLab issue URLs into platform, owner/repo, and number', () => {
  const gitee = parseIssueReference('https://gitee.com/acme/widgets/issues/042')
  assert.deepEqual(gitee, {
    platform: 'gitee',
    host: 'gitee.com',
    owner: 'acme',
    repo: 'widgets',
    ownerRepo: 'acme/widgets',
    number: '42',
    url: 'https://gitee.com/acme/widgets/issues/42',
  })
  assert.equal(canonicalIssueUrl('gitee', 'gitee.com', 'acme/widgets', '42'), gitee.url)

  const github = parseIssueReference(
    'https://github.com/acme/widgets/issues/9#issuecomment-123',
  )
  assert.equal(github.platform, 'github')
  assert.equal(github.ownerRepo, 'acme/widgets')
  assert.equal(github.number, '9')
  assert.equal(github.url, 'https://github.com/acme/widgets/issues/9')

  const gitlab = parseIssueReference('https://gitlab.com/group/sub/repo/-/issues/7')
  assert.equal(gitlab.platform, 'gitlab')
  assert.equal(gitlab.owner, 'group/sub')
  assert.equal(gitlab.repo, 'repo')
  assert.equal(gitlab.ownerRepo, 'group/sub/repo')
  assert.equal(gitlab.url, 'https://gitlab.com/group/sub/repo/-/issues/7')

  const selfHosted = parseIssueReference('https://github.example.com/acme/widgets/issues/3')
  assert.equal(selfHosted.platform, 'github')
  assert.equal(selfHosted.host, 'github.example.com')
})

test('parses a short reference with the platform from the repository remote', () => {
  const short = parseIssueReference('acme/widgets#42', { remote: giteeRemote })
  assert.equal(short.platform, 'gitee')
  assert.equal(short.ownerRepo, 'acme/widgets')
  assert.equal(short.number, '42')
  assert.equal(short.url, 'https://gitee.com/acme/widgets/issues/42')

  const gitlabRemote: TrackerRemote = {
    ...giteeRemote,
    platform: 'gitlab',
    host: 'gitlab.com',
    remoteUrl: 'git@gitlab.com:group/sub/repo.git',
    ownerRepo: 'group/sub/repo',
    apiBase: 'https://gitlab.com/api/v4',
  }
  const nested = parseIssueReference('group/sub/repo#7', { remote: gitlabRemote })
  assert.equal(nested.ownerRepo, 'group/sub/repo')
  assert.equal(nested.url, 'https://gitlab.com/group/sub/repo/-/issues/7')
})

test('rejects malformed references with a clear reason', () => {
  assert.throws(
    () => parseIssueReference(''),
    (error: unknown) => error instanceof IssueReferenceError && /reference is required/i.test(error.message),
  )
  assert.throws(
    () => parseIssueReference('acme/widgets#42'),
    (error: unknown) => error instanceof IssueReferenceError
      && /does not name its platform|repository worktree/i.test(error.message),
  )
  assert.throws(
    () => parseIssueReference('acme#42'),
    (error: unknown) => error instanceof IssueReferenceError
      && /does not name an owner and a repository|<owner>\/<repo>/i.test(error.message),
  )
  assert.throws(
    () => parseIssueReference('https://bitbucket.org/acme/widgets/issues/1'),
    (error: unknown) => error instanceof IssueReferenceError && /not a recognized Gitee, GitHub, or GitLab host/i.test(error.message),
  )
  assert.throws(
    () => parseIssueReference('https://gitee.com/acme/widgets/pulls/1'),
    (error: unknown) => error instanceof IssueReferenceError && /pull\/merge request/i.test(error.message),
  )
  assert.throws(
    () => parseIssueReference('https://gitee.com/acme/widgets'),
    (error: unknown) => error instanceof IssueReferenceError && /no \/issues\/<number> path/i.test(error.message),
  )
  assert.throws(
    () => parseIssueReference('https://gitee.com/acme/widgets/issues/0'),
    (error: unknown) => error instanceof IssueReferenceError && /positive issue number/i.test(error.message),
  )
  assert.throws(
    () => parseIssueReference('https://gitee.com/acme/widgets/issues/42/notes/1'),
    (error: unknown) => error instanceof IssueReferenceError && /unexpected path segments/i.test(error.message),
  )
  assert.throws(
    () => parseIssueReference('acme/widgets#42 extra'),
    (error: unknown) => error instanceof IssueReferenceError && /whitespace/i.test(error.message),
  )
})

test('parses issue title, body, and author metadata for each platform', () => {
  const fallback = { number: '42', url: 'https://gitee.com/acme/widgets/issues/42' }
  const gitee = parseIssuePayload('gitee', {
    number: 42,
    title: ' Save button loses input ',
    body: 'The form clears.',
    state: 'open',
    user: { login: 'alice', name: 'Alice' },
    html_url: 'https://gitee.com/acme/widgets/issues/42',
    created_at: '2026-12-17T01:02:03Z',
  }, fallback)
  assert.deepEqual(gitee, {
    number: '42',
    url: 'https://gitee.com/acme/widgets/issues/42',
    title: 'Save button loses input',
    body: 'The form clears.',
    author: { login: 'alice', name: 'Alice' },
    state: 'open',
    createdAt: '2026-12-17T01:02:03Z',
  })

  const github = parseIssuePayload('github', {
    number: 9,
    title: 'Crash on save',
    body: null,
    user: { login: 'bob' },
    html_url: 'https://github.com/acme/widgets/issues/9',
  }, { number: '9', url: 'https://github.com/acme/widgets/issues/9' })
  assert.equal(github?.body, '')
  assert.deepEqual(github?.author, { login: 'bob' })

  const gitlab = parseIssuePayload('gitlab', {
    iid: 7,
    title: 'Nested group issue',
    description: 'Description text.',
    author: { username: 'carol', name: 'Carol' },
    web_url: 'https://gitlab.com/group/sub/repo/-/issues/7',
  }, { number: '7', url: 'https://gitlab.com/group/sub/repo/-/issues/7' })
  assert.equal(gitlab?.body, 'Description text.')
  assert.deepEqual(gitlab?.author, { login: 'carol', name: 'Carol' })

  assert.equal(parseIssuePayload('gitee', { body: 'no title' }, fallback), undefined)
  assert.equal(parseIssuePayload('gitee', null, fallback), undefined)
})

test('parses comments and skips GitLab system notes and empty bodies', () => {
  const gitee = parseIssueComments('gitee', [
    { body: 'First', user: { login: 'alice' }, created_at: '2026-12-17T01:00:00Z' },
    { body: '   ', user: { login: 'bob' } },
  ])
  assert.deepEqual(gitee, [
    { author: 'alice', body: 'First', createdAt: '2026-12-17T01:00:00Z' },
  ])

  const gitlab = parseIssueComments('gitlab', [
    { body: 'System', author: { username: 'system' }, system: true },
    { body: 'Human', author: { username: 'carol' } },
  ])
  assert.deepEqual(gitlab, [{ author: 'carol', body: 'Human' }])
})

test('approval token binds the confirmed verdict to the issue content', () => {
  const reference = parseIssueReference('https://gitee.com/acme/widgets/issues/42')
  const first = issueApprovalToken(reference, 'Title', 'Body')
  assert.match(first, /^issue-import:v1:[0-9a-f]{64}$/u)
  assert.equal(issueApprovalToken(reference, 'Title', 'Body'), first)
  assert.notEqual(issueApprovalToken(reference, 'Title', 'Changed body'), first)
  assert.notEqual(
    issueApprovalToken(parseIssueReference('https://gitee.com/acme/widgets/issues/43'), 'Title', 'Body'),
    first,
  )
})

test('normalizes verdicts and rejects missing or non-concrete evidence', () => {
  const valid = normalizeIssueVerdict({
    verdict: 'yes',
    reasoning: 'The save path in src/task-tools.ts:517 drops the value before persisting.',
    references: ['`src/task-tools.ts:517`', './docs/DETAIL.md', 'src/task-tools.ts:517'],
  })
  assert.deepEqual(valid, {
    verdict: 'yes',
    reasoning: 'The save path in src/task-tools.ts:517 drops the value before persisting.',
    references: ['src/task-tools.ts:517', 'docs/DETAIL.md'],
  })

  assert.throws(
    () => normalizeIssueVerdict({ verdict: 'maybe', reasoning: 'x', references: ['src/a.ts'] }),
    (error: unknown) => error instanceof IssueVerdictError && /Verdict must be one of/u.test(error.message),
  )
  assert.throws(
    () => normalizeIssueVerdict({ verdict: 'yes', reasoning: '  ', references: ['src/a.ts'] }),
    (error: unknown) => error instanceof IssueVerdictError && /reasoning is required/i.test(error.message),
  )
  assert.throws(
    () => normalizeIssueVerdict({ verdict: 'yes', reasoning: 'real problem', references: [] }),
    (error: unknown) => error instanceof IssueVerdictError && /At least one concrete code or document reference/i.test(error.message),
  )
  assert.throws(
    () => normalizeIssueVerdict({ verdict: 'yes', reasoning: 'real problem', references: ['the save code'] }),
    (error: unknown) => error instanceof IssueVerdictError && /not a concrete code or document reference/i.test(error.message),
  )
})

test('rejects a verdict whose reasoning only restates the issue', () => {
  const verdict = {
    verdict: 'yes' as const,
    reasoning: 'The save button clears the form.',
    references: ['src/form.ts:12'],
  }
  assert.throws(
    () => assertVerdictNotRestatement(verdict, {
      title: 'Save button loses input',
      body: 'The save button clears the form.',
    }),
    (error: unknown) => error instanceof IssueVerdictError && /only restates/i.test(error.message),
  )
  assert.doesNotThrow(() => assertVerdictNotRestatement({
    verdict: 'yes',
    reasoning: 'src/form.ts:12 resets the model after the save succeeds.',
    references: ['src/form.ts:12'],
  }, {
    title: 'Save button loses input',
    body: 'The save button clears the form.',
  }))
})

test('truncates oversized issue bodies without losing the marker', () => {
  const short = truncateIssueBody('abc', 10)
  assert.deepEqual(short, { text: 'abc', truncated: false })
  const long = truncateIssueBody('abcdefghijklmnop', 10)
  assert.equal(long.truncated, true)
  assert.equal(long.text.length, 10)
  assert.ok(long.text.endsWith('…'))
})

test('renders and parses a traceable wontfix decision record', () => {
  const reference: ResolvedIssueReference = parseIssueReference(
    'https://gitee.com/acme/widgets/issues/42',
  )
  const rendered = renderWontfixRecord({
    reference,
    title: 'Save button loses input',
    author: 'Alice',
    body: 'The save button clears the form.',
    reasoning: 'Only the demo fixture does this; src/demo.ts:9 documents the intentional reset.',
    references: ['src/demo.ts:9', 'docs/DETAIL.md'],
    decidedAt: '2026-12-17T08:00:00.000Z',
  })
  assert.equal(rendered.fileName, 'gitee-acme-widgets-42.md')
  assert.equal(wontfixFileName(reference), rendered.fileName)
  assert.match(rendered.content, /^\*\*External:\*\* gitee:acme\/widgets#42 https:\/\/gitee\.com\/acme\/widgets\/issues\/42$/m)
  assert.match(rendered.content, /^\*\*Status:\*\* wontfix$/m)
  assert.match(rendered.content, /^\*\*Reasoning:\*\* Only the demo fixture/mu)
  assert.match(rendered.content, /^- src\/demo\.ts:9$/m)
  assert.equal(rendered.content.includes('**Kind:** bug'), false)
  assert.match(rendered.content, /not modified/i)

  const parsed = parseWontfixRecord(rendered.content)
  assert.ok(parsed)
  assert.equal(parsed.title, 'Save button loses input')
  assert.deepEqual(parsed.external, {
    platform: 'gitee',
    ownerRepo: 'acme/widgets',
    number: '42',
    url: 'https://gitee.com/acme/widgets/issues/42',
  })
  assert.match(parsed.reasoning ?? '', /intentional reset/)
  assert.deepEqual(parsed.references, ['src/demo.ts:9', 'docs/DETAIL.md'])
})
