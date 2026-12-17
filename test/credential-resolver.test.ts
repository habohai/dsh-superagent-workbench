import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { createTrackerTokenResolver } from '../src/credential-resolver.js'
import type { CredentialCommandRunner } from '../src/credential-resolver.js'

function contextWithCredentials(resolve: (ref: string) => Promise<{ value: string; source?: string } | undefined>): Context {
  return {
    get: (name: string) => (name === 'credentials' ? { resolve } : undefined),
  } as unknown as Context
}

function noCredentialsContext(): Context {
  return { get: () => undefined } as unknown as Context
}

test('reads a token from the DSH credential store first', async () => {
  const calls: string[] = []
  const resolver = createTrackerTokenResolver(contextWithCredentials(async (ref) => {
    calls.push(ref)
    return ref === 'GITEE_TOKEN' ? { value: 'stored-gitee-token', source: 'file' } : undefined
  }), { env: {} })
  const token = await resolver('gitee', 'gitee.com')
  assert.deepEqual(token, {
    value: 'stored-gitee-token',
    source: 'DSH credential store (GITEE_TOKEN, file)',
  })
  assert.deepEqual(calls, ['GITEE_TOKEN'])
})

test('resolves the credentials service lazily so a later activation is reused', async () => {
  let service: { resolve: (ref: string) => Promise<{ value: string; source: string } | undefined> } | undefined
  const ctx = { get: (name: string) => (name === 'credentials' ? service : undefined) } as unknown as Context
  const resolver = createTrackerTokenResolver(ctx, { env: {} })
  service = {
    async resolve(ref) {
      return ref === 'GITEE_TOKEN' ? { value: 'late-token', source: 'file' } : undefined
    },
  }
  assert.deepEqual(await resolver('gitee', 'gitee.com'), {
    value: 'late-token',
    source: 'DSH credential store (GITEE_TOKEN, file)',
  })
})

test('falls back to the ambient environment and never calls the CLI', async () => {
  let cliCalls = 0
  const resolver = createTrackerTokenResolver(noCredentialsContext(), {
    env: { GITHUB_TOKEN: 'env-github-token' },
    command: async () => {
      cliCalls += 1
      return { stdout: 'cli-token\n', stderr: '' }
    },
  })
  const token = await resolver('github', 'github.com')
  assert.deepEqual(token, {
    value: 'env-github-token',
    source: 'environment GITHUB_TOKEN',
  })
  assert.equal(cliCalls, 0)
})

test('skips an empty stored value and continues to the environment', async () => {
  const resolver = createTrackerTokenResolver(contextWithCredentials(async () => ({ value: '  ' })), {
    env: { GH_TOKEN: 'ambient-gh-token' },
  })
  const token = await resolver('github', 'github.com')
  assert.deepEqual(token, {
    value: 'ambient-gh-token',
    source: 'environment GH_TOKEN',
  })
})

test('reuses an existing gitee CLI login as a fallback', async () => {
  const calls: Array<{ command: string; args: readonly string[] }> = []
  const command: CredentialCommandRunner = async (name, args) => {
    calls.push({ command: name, args })
    return { stdout: 'gitee-cli-token\n', stderr: '' }
  }
  const resolver = createTrackerTokenResolver(noCredentialsContext(), { env: {}, command })
  const token = await resolver('gitee', 'gitee.com')
  assert.deepEqual(token, { value: 'gitee-cli-token', source: 'gitee CLI login' })
  assert.deepEqual(calls, [{
    command: 'gitee',
    args: ['auth', 'token', '--hostname', 'gitee.com'],
  }])
})

test('reuses a gh CLI login and never exposes stderr on failure', async () => {
  const command: CredentialCommandRunner = async (name) => {
    assert.equal(name, 'gh')
    return { stdout: 'gh-cli-token\n', stderr: 'warning: irrelevant' }
  }
  const resolver = createTrackerTokenResolver(noCredentialsContext(), { env: {}, command })
  assert.deepEqual(await resolver('github', 'github.com'), {
    value: 'gh-cli-token',
    source: 'gh CLI login',
  })
})

test('parses a glab auth status token as the GitLab CLI fallback', async () => {
  const command: CredentialCommandRunner = async (_name, args) => {
    if (args[1] === 'token') throw new Error('unsupported command')
    return {
      stdout: 'gitlab.com\n  ✓ Logged in as acme\n  Token: glpat-from-status\n',
      stderr: '',
    }
  }
  const resolver = createTrackerTokenResolver(noCredentialsContext(), { env: {}, command })
  assert.deepEqual(await resolver('gitlab', 'gitlab.com'), {
    value: 'glpat-from-status',
    source: 'glab CLI login',
  })
})

test('returns undefined when no store, environment, or CLI login is available', async () => {
  const command: CredentialCommandRunner = async () => {
    throw new Error('not signed in')
  }
  const resolver = createTrackerTokenResolver(noCredentialsContext(), { env: {}, command })
  assert.equal(await resolver('gitlab', 'gitlab.com'), undefined)
})

test('a credential store read failure falls through to the environment', async () => {
  const resolver = createTrackerTokenResolver(contextWithCredentials(async () => {
    throw new Error('store unavailable')
  }), { env: { GITLAB_TOKEN: 'env-gitlab-token' } })
  assert.deepEqual(await resolver('gitlab', 'gitlab.com'), {
    value: 'env-gitlab-token',
    source: 'environment GITLAB_TOKEN',
  })
})
