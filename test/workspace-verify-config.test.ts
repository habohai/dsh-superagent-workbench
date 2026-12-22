import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  WORKSPACE_VERIFY_CONFIG_RELATIVE_PATH,
  parseWorkspaceVerifyConfig,
  readWorkspaceVerifyConfig,
  resolveWorkspaceVerifyConfig,
  workspaceVerifyConfigPath,
} from '../src/workspace-verify-config.js'
import { DEFAULT_VERIFY_TIMEOUT_MS } from '../src/config.js'
import type { VerificationConfig } from '../src/config.js'

const profile: VerificationConfig = {
  timing: 'each',
  repos: {
    'repo-a': { command: 'profile-a', timeoutMs: 1111 },
    'repo-b': { command: 'profile-b', timeoutMs: 2222 },
  },
}

async function makeWorkspace(text?: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'workspace-verify-config-'))
  if (text !== undefined) {
    await mkdir(join(root, '.scratch'), { recursive: true })
    await writeFile(workspaceVerifyConfigPath(root), text, 'utf8')
  }
  return root
}

describe('Workspace verification config parser', () => {
  test('the config path is the Workspace root .scratch/verify-config.json', () => {
    assert.equal(WORKSPACE_VERIFY_CONFIG_RELATIVE_PATH, '.scratch/verify-config.json')
    assert.equal(workspaceVerifyConfigPath('/workspace/demo'), join('/workspace/demo', '.scratch', 'verify-config.json'))
  })

  test('keeps the timing and each slot command / timeoutMs separately', () => {
    const parsed = parseWorkspaceVerifyConfig(JSON.stringify({
      timing: 'closeout',
      repos: {
        'repo-a': { command: 'pnpm check', timeoutMs: 1_800_000 },
        'repo-b': { command: 'mvn verify', timeoutMs: 42_000 },
      },
    }))
    assert.equal(parsed.ok, true)
    assert.deepEqual(parsed.ok ? parsed.config : undefined, {
      timing: 'closeout',
      repos: {
        'repo-a': { command: 'pnpm check', timeoutMs: 1_800_000 },
        'repo-b': { command: 'mvn verify', timeoutMs: 42_000 },
      },
    })
  })

  test('omitted timing defaults to each and omitted repos is an empty map', () => {
    const timingOnly = parseWorkspaceVerifyConfig(JSON.stringify({ timing: 'closeout' }))
    assert.deepEqual(timingOnly, { ok: true, config: { timing: 'closeout', repos: {} } })
    const reposOnly = parseWorkspaceVerifyConfig(JSON.stringify({
      repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 10 } },
    }))
    assert.deepEqual(reposOnly, {
      ok: true,
      config: { timing: 'each', repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 10 } } },
    })
  })

  test('an omitted timeoutMs takes the profile default', () => {
    const parsed = parseWorkspaceVerifyConfig(JSON.stringify({
      repos: { 'repo-a': { command: 'pnpm check' } },
    }))
    assert.equal(parsed.ok, true)
    assert.equal(parsed.ok ? parsed.config.repos['repo-a']?.timeoutMs : undefined, DEFAULT_VERIFY_TIMEOUT_MS)
  })

  test('invalid JSON is a readable parse problem', () => {
    const parsed = parseWorkspaceVerifyConfig('{ "timing": "each", ')
    assert.equal(parsed.ok, false)
    assert.match(parsed.ok ? '' : parsed.error, /not valid JSON/)
  })

  test('a non-object document, bad timing, empty command and non-positive timeoutMs are invalid', () => {
    const cases: Array<[string, RegExp]> = [
      ['[]', /must be a JSON object/],
      ['null', /must be a JSON object/],
      ['{"timing":"sometimes"}', /"timing" must be one of/],
      ['{"repos":[]}', /"repos" must be an object/],
      ['{"repos":{"repo-a":"pnpm check"}}', /entry for slot "repo-a" must be an object/],
      ['{"repos":{"repo-a":{"command":"  ","timeoutMs":10}}}', /slot "repo-a" needs a non-empty string command/],
      ['{"repos":{"repo-a":{"command":"pnpm check","timeoutMs":0}}}', /slot "repo-a" needs a positive number timeoutMs/],
      ['{"repos":{"repo-a":{"command":"pnpm check","timeoutMs":-5}}}', /slot "repo-a" needs a positive number timeoutMs/],
      ['{"repos":{"repo-a":{"command":"pnpm check","timeoutMs":"10"}}}', /slot "repo-a" needs a positive number timeoutMs/],
      ['{"repos":{"repo-a":{"command":"pnpm check","timeoutMs":null}}}', /slot "repo-a" needs a positive number timeoutMs/],
    ]
    for (const [text, expected] of cases) {
      const parsed = parseWorkspaceVerifyConfig(text)
      assert.equal(parsed.ok, false, text)
      assert.match(parsed.ok ? '' : parsed.error, expected, text)
    }
  })
})

describe('Workspace verification config read path', () => {
  test('an absent file is absent and resolution falls back to the profile table', async () => {
    const root = await makeWorkspace()
    const read = await readWorkspaceVerifyConfig(root)
    assert.equal(read.status, 'absent')
    const resolved = await resolveWorkspaceVerifyConfig({ workspace: root, profile })
    assert.deepEqual(resolved, { source: 'profile', config: profile })
  })

  test('the Workspace file wins over profile timing and per-slot commands, without merging slots', async () => {
    const root = await makeWorkspace(JSON.stringify({
      timing: 'closeout',
      repos: {
        'repo-a': { command: 'workspace-a', timeoutMs: 31_000 },
        'repo-b': { command: 'workspace-b', timeoutMs: 32_000 },
      },
    }))
    const read = await readWorkspaceVerifyConfig(root)
    assert.equal(read.status, 'valid')
    assert.equal(read.status === 'valid' ? read.config.timing : undefined, 'closeout')
    const resolved = await resolveWorkspaceVerifyConfig({ workspace: root, profile })
    assert.equal(resolved.source, 'workspace')
    if (resolved.source !== 'workspace') throw new Error('expected the Workspace file to win')
    assert.equal(resolved.config.timing, 'closeout')
    assert.deepEqual(resolved.config.repos['repo-a'], { command: 'workspace-a', timeoutMs: 31_000 })
    assert.deepEqual(resolved.config.repos['repo-b'], { command: 'workspace-b', timeoutMs: 32_000 })
    assert.equal(resolved.config.repos['repo-a']?.command === 'profile-a', false)

    const partial = await makeWorkspace(JSON.stringify({
      repos: { 'repo-a': { command: 'workspace-only-a', timeoutMs: 33_000 } },
    }))
    const partialResolved = await resolveWorkspaceVerifyConfig({ workspace: partial, profile })
    assert.equal(partialResolved.source, 'workspace')
    if (partialResolved.source !== 'workspace') throw new Error('expected the Workspace file to win')
    assert.equal(partialResolved.config.repos['repo-a']?.command, 'workspace-only-a')
    assert.equal(partialResolved.config.repos['repo-b'], undefined,
      'a present Workspace file is authoritative; the profile slot is not merged into it')
    assert.equal(partialResolved.config.timing, 'each')
  })

  test('the Workspace file timing is what resolution reports', async () => {
    const root = await makeWorkspace(JSON.stringify({ timing: 'closeout', repos: {} }))
    const closeout = await resolveWorkspaceVerifyConfig({ workspace: root, profile })
    assert.equal(closeout.source, 'workspace')
    assert.equal(closeout.source === 'workspace' ? closeout.config.timing : undefined, 'closeout')
    assert.equal(closeout.source === 'workspace' ? closeout.config.timing === profile.timing : true, false)

    const eachRoot = await makeWorkspace(JSON.stringify({ timing: 'each', repos: {} }))
    const each = await resolveWorkspaceVerifyConfig({ workspace: eachRoot, profile })
    assert.equal(each.source, 'workspace')
    assert.equal(each.source === 'workspace' ? each.config.timing : undefined, 'each')
  })

  test('bad JSON is invalid, names the file, and never falls back to the profile', async () => {
    const root = await makeWorkspace('{ not json')
    const read = await readWorkspaceVerifyConfig(root)
    assert.equal(read.status, 'invalid')
    if (read.status !== 'invalid') throw new Error('expected an invalid config')
    assert.equal(read.path, workspaceVerifyConfigPath(root))
    assert.match(read.message, /Invalid Workspace verification config/)
    assert.ok(read.message.includes(read.path), 'the message names the invalid file')
    assert.match(read.message, /not valid JSON/)
    assert.match(read.message, /not skipped/)
    const resolved = await resolveWorkspaceVerifyConfig({ workspace: root, profile })
    assert.equal(resolved.source, 'invalid')
    assert.equal(resolved.source === 'invalid' ? resolved.message : '', read.message)
  })

  test('an empty command is invalid and names the slot', async () => {
    const root = await makeWorkspace(JSON.stringify({
      repos: { 'repo-a': { command: '', timeoutMs: 10 } },
    }))
    const read = await readWorkspaceVerifyConfig(root)
    assert.equal(read.status, 'invalid')
    assert.match(read.status === 'invalid' ? read.message : '', /slot "repo-a" needs a non-empty string command/)
    assert.equal((await resolveWorkspaceVerifyConfig({ workspace: root, profile })).source, 'invalid')
  })

  test('a non-positive timeoutMs is invalid and names the slot', async () => {
    const root = await makeWorkspace(JSON.stringify({
      repos: { 'repo-b': { command: 'pnpm check', timeoutMs: -1 } },
    }))
    const read = await readWorkspaceVerifyConfig(root)
    assert.equal(read.status, 'invalid')
    assert.match(read.status === 'invalid' ? read.message : '', /slot "repo-b" needs a positive number timeoutMs/)
    assert.equal((await resolveWorkspaceVerifyConfig({ workspace: root, profile })).source, 'invalid')
  })

  test('an unreadable path is invalid, not absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workspace-verify-config-dir-'))
    await mkdir(workspaceVerifyConfigPath(root), { recursive: true })
    const read = await readWorkspaceVerifyConfig(root)
    assert.equal(read.status, 'invalid')
    assert.match(read.status === 'invalid' ? read.message : '', /could not be read/)
    assert.equal((await resolveWorkspaceVerifyConfig({ workspace: root, profile })).source, 'invalid')
  })
})
