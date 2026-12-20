import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseTrackerRemote } from '../src/issue-tracker.js'
import {
  parsePullRequestResponse,
  pullRequestCreateRequest,
  pullRequestFailureMessage,
} from '../src/pull-request.js'

function remote(url: string) {
  const parsed = parseTrackerRemote(url)
  assert.notEqual(parsed, undefined)
  return parsed!
}

test('a GitHub open-pull-request may target main and uses head/base', () => {
  const tracker = remote('https://github.com/owner/repo.git')
  const request = pullRequestCreateRequest(tracker, 'gh-secret-token', {
    title: 'Add the thing',
    body: 'Body text',
    source: 'feature/thing',
    target: 'main',
  })
  assert.equal(request.method, 'POST')
  assert.equal(request.url, 'https://api.github.com/repos/owner/repo/pulls')
  assert.equal(request.headers.Authorization, 'Bearer gh-secret-token')
  assert.equal(request.headers['Content-Type'], 'application/json')
  const payload = JSON.parse(request.body)
  assert.deepEqual(payload, {
    title: 'Add the thing',
    body: 'Body text',
    head: 'feature/thing',
    base: 'main',
  })
  assert.equal(request.url.includes('gh-secret-token'), false)
})

test('a Gitee open-pull-request uses the Gitee API root and token header', () => {
  const tracker = remote('git@gitee.com:owner/repo.git')
  const request = pullRequestCreateRequest(tracker, 'gitee-secret-token', {
    title: 'Merge feature',
    body: 'Body text',
    source: 'feature/thing',
    target: 'master',
  })
  assert.equal(request.method, 'POST')
  assert.equal(request.url, 'https://gitee.com/api/v5/repos/owner/repo/pulls')
  assert.equal(request.headers.Authorization, 'token gitee-secret-token')
  const payload = JSON.parse(request.body)
  assert.equal(payload.head, 'feature/thing')
  assert.equal(payload.base, 'master')
  assert.equal(payload.title, 'Merge feature')
})

test('a GitLab merge request encodes the project and uses source_branch/target_branch', () => {
  const tracker = remote('https://gitlab.com/group/sub/repo.git')
  assert.equal(tracker.ownerRepo, 'group/sub/repo')
  const request = pullRequestCreateRequest(tracker, 'gl-secret-token', {
    title: 'Merge feature',
    body: 'Body text',
    source: 'feature/thing',
    target: 'main',
  })
  assert.equal(request.method, 'POST')
  assert.equal(
    request.url,
    'https://gitlab.com/api/v4/projects/group%2Fsub%2Frepo/merge_requests',
  )
  assert.equal(request.headers['PRIVATE-TOKEN'], 'gl-secret-token')
  const payload = JSON.parse(request.body)
  assert.deepEqual(payload, {
    title: 'Merge feature',
    description: 'Body text',
    source_branch: 'feature/thing',
    target_branch: 'main',
  })
})

test('pull request responses are parsed per platform', () => {
  assert.deepEqual(
    parsePullRequestResponse('github', { number: 42, html_url: 'https://github.com/o/r/pull/42' }),
    { number: '42', url: 'https://github.com/o/r/pull/42' },
  )
  assert.deepEqual(
    parsePullRequestResponse('gitee', { number: 7, html_url: 'https://gitee.com/o/r/pulls/7' }),
    { number: '7', url: 'https://gitee.com/o/r/pulls/7' },
  )
  assert.deepEqual(
    parsePullRequestResponse('gitlab', { iid: 9, web_url: 'https://gitlab.com/g/r/-/merge_requests/9' }),
    { number: '9', url: 'https://gitlab.com/g/r/-/merge_requests/9' },
  )
  assert.equal(parsePullRequestResponse('github', { number: 0, html_url: 'https://x.test/pull/0' }), undefined)
  assert.equal(parsePullRequestResponse('github', { number: 1, html_url: 'javascript:alert(1)' }), undefined)
  assert.equal(parsePullRequestResponse('gitlab', { number: 1, html_url: 'https://x.test/pull/1' }), undefined)
  assert.equal(parsePullRequestResponse('github', null), undefined)
})

test('the pull request failure message names the status and redacts the token', () => {
  const tracker = remote('https://github.com/owner/repo.git')
  const text = pullRequestFailureMessage(
    'github',
    422,
    tracker,
    'validation failed for token gh-secret-token: no commits between branches',
    'gh-secret-token',
  )
  assert.match(text, /HTTP 422/)
  assert.match(text, /source and target branches/)
  assert.equal(text.includes('gh-secret-token'), false)
  assert.match(text, /No pull request was created/)
})

test('an unrecognized remote is not treated as a pull request tracker', () => {
  assert.equal(parseTrackerRemote('https://example.invalid/owner/repo.git'), undefined)
})
