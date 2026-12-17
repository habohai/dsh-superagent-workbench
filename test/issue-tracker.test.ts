import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  apiFailureMessage,
  issueRequest,
  parseIssueResponse,
  parseTrackerRemote,
  sanitizeRemoteUrl,
  trackerCliHint,
  trackerCredentialRefs,
} from '../src/issue-tracker.js'

test('detects Gitee SSH and HTTPS remotes first', () => {
  const ssh = parseTrackerRemote('git@gitee.com:acme/widgets.git')
  assert.equal(ssh?.platform, 'gitee')
  assert.equal(ssh?.host, 'gitee.com')
  assert.equal(ssh?.owner, 'acme')
  assert.equal(ssh?.repo, 'widgets')
  assert.equal(ssh?.ownerRepo, 'acme/widgets')
  assert.equal(ssh?.apiBase, 'https://gitee.com/api/v5')

  const https = parseTrackerRemote('https://gitee.com/acme/widgets.git')
  assert.equal(https?.platform, 'gitee')
  assert.equal(https?.ownerRepo, 'acme/widgets')

  const noSuffix = parseTrackerRemote('https://gitee.com/acme/widgets')
  assert.equal(noSuffix?.ownerRepo, 'acme/widgets')
})

test('detects GitHub SSH and HTTPS remotes', () => {
  const ssh = parseTrackerRemote('git@github.com:habohai/dsh-superagent-workbench.git')
  assert.equal(ssh?.platform, 'github')
  assert.equal(ssh?.ownerRepo, 'habohai/dsh-superagent-workbench')
  assert.equal(ssh?.apiBase, 'https://api.github.com')

  const https = parseTrackerRemote('https://github.com/habohai/dsh-superagent-workbench')
  assert.equal(https?.platform, 'github')
  assert.equal(https?.ownerRepo, 'habohai/dsh-superagent-workbench')
})

test('detects GitLab SSH and HTTPS remotes, including nested groups', () => {
  const ssh = parseTrackerRemote('git@gitlab.com:group/subgroup/project.git')
  assert.equal(ssh?.platform, 'gitlab')
  assert.equal(ssh?.owner, 'group/subgroup')
  assert.equal(ssh?.repo, 'project')
  assert.equal(ssh?.ownerRepo, 'group/subgroup/project')
  assert.equal(ssh?.apiBase, 'https://gitlab.com/api/v4')

  const https = parseTrackerRemote('https://gitlab.com/group/subgroup/project.git')
  assert.equal(https?.platform, 'gitlab')
  assert.equal(https?.ownerRepo, 'group/subgroup/project')
})

test('supports ssh:// remotes with an explicit port', () => {
  const remote = parseTrackerRemote('ssh://git@gitee.example.com:2222/acme/widgets.git')
  assert.equal(remote?.platform, 'gitee')
  assert.equal(remote?.ownerRepo, 'acme/widgets')
  assert.equal(remote?.apiBase, 'https://gitee.example.com:2222/api/v5')
})

test('rejects unsupported hosts and malformed project paths', () => {
  assert.equal(parseTrackerRemote('git@bitbucket.org:acme/widgets.git'), undefined)
  assert.equal(parseTrackerRemote('https://example.com/acme'), undefined)
  assert.equal(parseTrackerRemote('git@github.com:acme/widgets/extra.git'), undefined)
  assert.equal(parseTrackerRemote(''), undefined)
  assert.equal(parseTrackerRemote('not a remote'), undefined)
})

test('strips credentials embedded in an HTTP(S) remote before display', () => {
  const remote = parseTrackerRemote('https://user:secret-token@gitee.com/acme/widgets.git')
  assert.equal(remote?.ownerRepo, 'acme/widgets')
  assert.equal(remote?.remoteUrl.includes('secret-token'), false)
  assert.equal(sanitizeRemoteUrl('https://user:secret-token@gitee.com/acme/widgets.git')
    .includes('secret-token'), false)
  assert.equal(sanitizeRemoteUrl('git@gitee.com:acme/widgets.git'), 'git@gitee.com:acme/widgets.git')
})

test('builds a Gitee create request with the token only in the header', () => {
  const remote = parseTrackerRemote('git@gitee.com:acme/widgets.git')
  assert.ok(remote)
  const request = issueRequest(remote, 'gitee-secret', {
    title: 'Save button loses input',
    body: 'Body',
  })
  assert.equal(request.method, 'POST')
  assert.equal(request.url, 'https://gitee.com/api/v5/repos/acme/widgets/issues')
  assert.equal(request.headers.Authorization, 'token gitee-secret')
  assert.equal(request.url.includes('gitee-secret'), false)
  assert.deepEqual(JSON.parse(request.body), {
    title: 'Save button loses input',
    body: 'Body',
  })
})

test('builds GitHub and GitLab update requests for an existing issue', () => {
  const github = parseTrackerRemote('git@github.com:acme/widgets.git')
  assert.ok(github)
  const githubRequest = issueRequest(github, 'gh-secret', { title: 'T', body: 'B' }, '12')
  assert.equal(githubRequest.method, 'PATCH')
  assert.equal(githubRequest.url, 'https://api.github.com/repos/acme/widgets/issues/12')
  assert.equal(githubRequest.headers.Authorization, 'Bearer gh-secret')
  assert.equal(githubRequest.headers['X-GitHub-Api-Version'], '2022-11-28')

  const gitlab = parseTrackerRemote('git@gitlab.com:group/sub/project.git')
  assert.ok(gitlab)
  const gitlabRequest = issueRequest(gitlab, 'gl-secret', { title: 'T', body: 'B' }, '7')
  assert.equal(gitlabRequest.method, 'PUT')
  assert.equal(
    gitlabRequest.url,
    'https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject/issues/7',
  )
  assert.equal(gitlabRequest.headers['PRIVATE-TOKEN'], 'gl-secret')
  assert.deepEqual(JSON.parse(gitlabRequest.body), { title: 'T', description: 'B' })
})

test('parses each platform response shape', () => {
  assert.deepEqual(
    parseIssueResponse('gitee', { number: 42, html_url: 'https://gitee.com/acme/widgets/issues/42' }),
    { number: '42', url: 'https://gitee.com/acme/widgets/issues/42' },
  )
  assert.deepEqual(
    parseIssueResponse('github', { number: '9', html_url: 'https://github.com/acme/widgets/issues/9' }),
    { number: '9', url: 'https://github.com/acme/widgets/issues/9' },
  )
  assert.deepEqual(
    parseIssueResponse('gitlab', { iid: 3, web_url: 'https://gitlab.com/group/project/-/issues/3' }),
    { number: '3', url: 'https://gitlab.com/group/project/-/issues/3' },
  )
  assert.equal(parseIssueResponse('gitee', { html_url: 'https://gitee.com/acme/widgets/issues/1' }), undefined)
  assert.equal(parseIssueResponse('github', { number: 1, html_url: 'not-a-url' }), undefined)
})

test('API failures name the missing permission and redact the credential', () => {
  const remote = parseTrackerRemote('git@gitlab.com:group/project.git')
  assert.ok(remote)
  const message = apiFailureMessage(
    'gitlab',
    403,
    remote,
    '{"message":"403 Forbidden"}',
    'glpat-super-secret',
  )
  assert.match(message, /issue-write permission/i)
  assert.match(message, /GITLAB_TOKEN/)
  assert.match(message, /glab auth login/)
  assert.equal(message.includes('glpat-super-secret'), false)

  const unauthorized = apiFailureMessage('gitee', 401, remote, '{"message":"bad token"}', 'gitee-secret')
  assert.match(unauthorized, /HTTP 401/)
  assert.match(unauthorized, /GITEE_TOKEN/)
  assert.equal(unauthorized.includes('gitee-secret'), false)
})

test('credential references and CLI hints cover all three platforms', () => {
  assert.equal(trackerCredentialRefs('gitee')[0], 'GITEE_TOKEN')
  assert.equal(trackerCredentialRefs('github')[0], 'GITHUB_TOKEN')
  assert.equal(trackerCredentialRefs('gitlab')[0], 'GITLAB_TOKEN')
  assert.match(trackerCliHint('gitee'), /gitee auth login/)
  assert.match(trackerCliHint('github'), /gh auth login/)
  assert.match(trackerCliHint('gitlab'), /glab auth login/)
})
