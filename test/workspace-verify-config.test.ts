import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  MAX_SETUP_CANDIDATES,
  MAX_VERIFY_CANDIDATES,
  WORKSPACE_VERIFY_CONFIG_AUDIT_RELATIVE_PATH,
  WORKSPACE_VERIFY_CONFIG_RELATIVE_PATH,
  applyWorkspaceVerifyConfigUpdate,
  materializeProfileVerifyConfigUpdate,
  parseWorkspaceVerifyConfig,
  probeWorkspaceSetupCandidates,
  probeWorkspaceVerifyCandidates,
  readWorkspaceVerifyConfig,
  readWorkspaceVerifyConfigAudit,
  readWorkspaceVerifyVisibility,
  resolveWorkspaceVerifyConfig,
  workspaceVerifyConfigAuditPath,
  workspaceVerifyConfigPath,
} from '../src/workspace-verify-config.js'
import { DEFAULT_VERIFY_TIMEOUT_MS } from '../src/config.js'
import type { VerificationConfig } from '../src/config.js'
import { WorkspaceStore, workspaceStatePath } from '../src/workspace-store.js'
import { createWorkspaceOperations } from '../src/workspace-operations.js'
import type { SetWorkspaceVerifyConfigInput } from '../src/workspace-operations.js'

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

  test('keeps the optional setup convention next to command and timeoutMs', () => {
    const parsed = parseWorkspaceVerifyConfig(JSON.stringify({
      timing: 'closeout',
      repos: {
        'repo-a': { command: 'pnpm check', timeoutMs: 10, setup: 'pnpm install' },
      },
    }))
    assert.equal(parsed.ok, true)
    assert.deepEqual(parsed.ok ? parsed.config.repos['repo-a'] : undefined, {
      command: 'pnpm check',
      timeoutMs: 10,
      setup: 'pnpm install',
    })
  })

  test('a setup-only repo entry is valid and no-setup entries keep their exact old shape', () => {
    const setupOnly = parseWorkspaceVerifyConfig(JSON.stringify({
      repos: { docs: { setup: 'uv sync' } },
    }))
    assert.equal(setupOnly.ok, true)
    assert.deepEqual(setupOnly.ok ? setupOnly.config.repos.docs : undefined, {
      timeoutMs: DEFAULT_VERIFY_TIMEOUT_MS,
      setup: 'uv sync',
    })
    const legacy = parseWorkspaceVerifyConfig(JSON.stringify({
      repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 10 } },
    }))
    assert.equal(legacy.ok, true)
    assert.equal('setup' in (legacy.ok ? legacy.config.repos['repo-a'] ?? {} : {}), false,
      'the parser omits setup entirely when the file does not set it')
    if (legacy.ok) {
      assert.deepEqual(legacy.config.repos['repo-a'], { command: 'pnpm check', timeoutMs: 10 })
      assert.equal(JSON.stringify(legacy.config), JSON.stringify({
        timing: 'each',
        repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 10 } },
      }))
    }
  })

  test('a setup that is not a non-empty string is rejected readably', () => {
    const cases: Array<[string, RegExp]> = [
      ['{"repos":{"repo-a":{"command":"pnpm check","setup":""}}}', /slot "repo-a" needs a non-empty string setup/],
      ['{"repos":{"repo-a":{"command":"pnpm check","setup":"  "}}}', /slot "repo-a" needs a non-empty string setup/],
      ['{"repos":{"repo-a":{"command":"pnpm check","setup":5}}}', /slot "repo-a" needs a non-empty string setup/],
      ['{"repos":{"repo-a":{"setup":null}}}', /slot "repo-a" needs a non-empty string setup/],
      ['{"repos":{"repo-a":{}}}', /slot "repo-a" needs a non-empty string command/],
    ]
    for (const [text, expected] of cases) {
      const parsed = parseWorkspaceVerifyConfig(text)
      assert.equal(parsed.ok, false, text)
      assert.match(parsed.ok ? '' : parsed.error, expected, text)
    }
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

  test('keeps the optional affected selection config and defaults its timeout to the repo timeout', () => {
    const parsed = parseWorkspaceVerifyConfig(JSON.stringify({
      timing: 'closeout',
      repos: {
        'repo-a': {
          command: 'pnpm check',
          timeoutMs: 1_800_000,
          affected: {
            command: 'pnpm run test:affected -- {tests}',
            map: { 'src/task-verification.ts': ['test/task-verification.test.ts'] },
          },
        },
      },
    }))
    assert.equal(parsed.ok, true)
    assert.deepEqual(parsed.ok ? parsed.config.repos['repo-a'] : undefined, {
      command: 'pnpm check',
      timeoutMs: 1_800_000,
      affected: {
        command: 'pnpm run test:affected -- {tests}',
        timeoutMs: 1_800_000,
        map: { 'src/task-verification.ts': ['test/task-verification.test.ts'] },
      },
    })
    const explicit = parseWorkspaceVerifyConfig(JSON.stringify({
      repos: {
        'repo-a': {
          command: 'pnpm check',
          timeoutMs: 1_800_000,
          affected: { command: 'x {tests}', timeoutMs: 5, map: {} },
        },
      },
    }))
    assert.equal(explicit.ok, true)
    assert.equal(explicit.ok ? explicit.config.repos['repo-a']?.affected?.timeoutMs : undefined, 5)
    assert.deepEqual(explicit.ok ? explicit.config.repos['repo-a']?.affected?.map : undefined, {})
  })

  test('invalid affected config shapes are rejected readably', () => {
    const cases: Array<[unknown, RegExp]> = [
      ['nope', /"affected" must be an object/],
      [{ command: '  ' }, /"affected" needs a non-empty string command/],
      [{ command: 'x', timeoutMs: 0 }, /"affected" needs a positive number timeoutMs/],
      [{ command: 'x', timeoutMs: '5' }, /"affected" needs a positive number timeoutMs/],
      [{ command: 'x', map: [] }, /"affected"\.map must be an object/],
      [{ command: 'x', map: { '': ['test/a.test.ts'] } }, /must not contain an empty path pattern/],
      [{ command: 'x', map: { 'src/**': [] } }, /non-empty array of non-empty test paths/],
      [{ command: 'x', map: { 'src/**': [' '] } }, /non-empty array of non-empty test paths/],
      [{ command: 'x', map: { 'src/**': 'test/a.test.ts' } }, /non-empty array of non-empty test paths/],
    ]
    for (const [affected, expected] of cases) {
      const parsed = parseWorkspaceVerifyConfig(JSON.stringify({
        repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 10, affected } },
      }))
      assert.equal(parsed.ok, false, JSON.stringify(affected))
      assert.match(parsed.ok ? '' : parsed.error, expected, JSON.stringify(affected))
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

  test('setup is read back and kept in the gate view, while a setup-only slot is not a verification command', async () => {
    const root = await makeWorkspace(JSON.stringify({
      timing: 'closeout',
      repos: {
        api: { command: 'pnpm check', timeoutMs: 30_000, setup: 'pnpm install' },
        docs: { setup: 'uv sync' },
      },
    }))
    const read = await readWorkspaceVerifyConfig(root)
    assert.equal(read.status, 'valid')
    assert.equal(read.status === 'valid' ? read.config.repos.api?.setup : undefined, 'pnpm install')
    assert.equal(read.status === 'valid' ? read.config.repos.docs?.setup : undefined, 'uv sync')
    assert.equal(read.status === 'valid' ? read.config.repos.docs?.command : undefined, undefined)

    const resolved = await resolveWorkspaceVerifyConfig({ workspace: root, profile })
    assert.equal(resolved.source, 'workspace')
    if (resolved.source !== 'workspace') throw new Error('expected the Workspace file to win')
    assert.deepEqual(resolved.config.repos.api, {
      command: 'pnpm check',
      timeoutMs: 30_000,
      setup: 'pnpm install',
    })
    assert.equal(resolved.config.repos.docs, undefined,
      'a slot that records only a setup convention has no verification command to run')
  })

  test('a setup-only Workspace file does not suppress profile commands or timing', async () => {
    const root = await makeWorkspace(JSON.stringify({
      timing: 'each',
      repos: { docs: { setup: 'uv sync' } },
    }))
    const closeoutProfile: VerificationConfig = {
      timing: 'closeout',
      repos: { 'repo-a': { command: 'profile-a', timeoutMs: 1111 } },
    }
    const resolved = await resolveWorkspaceVerifyConfig({ workspace: root, profile: closeoutProfile })
    assert.deepEqual(resolved, { source: 'profile', config: closeoutProfile },
      'the setup-only file neither hides the profile command nor replaces its closeout timing')
    const visibility = await readWorkspaceVerifyVisibility({ workspace: root, profile: closeoutProfile })
    assert.deepEqual(visibility, {
      status: 'configured',
      source: 'profile',
      path: workspaceVerifyConfigPath(root),
      unconfigured: false,
    }, 'visibility reports the profile that actually supplies the command, not the setup-only file')

    const emptyProfile: VerificationConfig = { timing: 'closeout', repos: {} }
    const emptyResolved = await resolveWorkspaceVerifyConfig({ workspace: root, profile: emptyProfile })
    assert.deepEqual(emptyResolved, { source: 'profile', config: emptyProfile })
    const emptyVisibility = await readWorkspaceVerifyVisibility({ workspace: root, profile: emptyProfile })
    assert.equal(emptyVisibility.status, 'unconfigured',
      'with no executable command anywhere a setup-only file must not count as configured')
    assert.equal(emptyVisibility.unconfigured, true)
    assert.equal(emptyVisibility.source, undefined)
    assert.equal(emptyVisibility.nextStep, 'probe-and-confirm')
    assert.match(emptyVisibility.reminder ?? '', /no verification configured/i)

    const blankProfile: VerificationConfig = {
      timing: 'each',
      repos: { 'repo-a': { command: '   ', timeoutMs: 1111 } },
    }
    assert.equal((await readWorkspaceVerifyVisibility({ workspace: root, profile: blankProfile })).status,
      'unconfigured', 'a profile entry without an executable command is not a verification command')
  })

  test('command-bearing Workspace files stay authoritative and old timing-only files keep their behavior', async () => {
    const withCommand = await makeWorkspace(JSON.stringify({
      timing: 'each',
      repos: {
        'repo-a': { command: 'workspace-a', timeoutMs: 31_000, setup: 'pnpm install' },
      },
    }))
    const resolved = await resolveWorkspaceVerifyConfig({
      workspace: withCommand,
      profile: {
        timing: 'closeout',
        repos: { 'repo-b': { command: 'profile-b', timeoutMs: 2222 } },
      },
    })
    assert.equal(resolved.source, 'workspace')
    if (resolved.source !== 'workspace') throw new Error('expected the command-bearing Workspace file to win')
    assert.equal(resolved.config.timing, 'each')
    assert.deepEqual(resolved.config.repos['repo-a'], {
      command: 'workspace-a',
      timeoutMs: 31_000,
      setup: 'pnpm install',
    })
    assert.equal(resolved.config.repos['repo-b'], undefined,
      'a command-bearing Workspace file is not merged with profile slots')

    const timingOnly = await makeWorkspace(JSON.stringify({ timing: 'closeout' }))
    const legacyResolution = await resolveWorkspaceVerifyConfig({
      workspace: timingOnly,
      profile: { timing: 'each', repos: { 'repo-a': { command: 'profile-a', timeoutMs: 1111 } } },
    })
    assert.equal(legacyResolution.source, 'workspace')
    assert.equal(legacyResolution.source === 'workspace' ? legacyResolution.config.timing : undefined, 'closeout')
    const legacyVisibility = await readWorkspaceVerifyVisibility({ workspace: timingOnly })
    assert.equal(legacyVisibility.status, 'configured')
    assert.equal(legacyVisibility.source, 'workspace')
  })

  test('a command-bearing Workspace file carries its affected selection into the gate view', async () => {
    const affected = {
      command: 'pnpm run test:affected -- {tests}',
      timeoutMs: 300_000,
      map: { 'src/task-verification.ts': ['test/task-verification.test.ts'] },
    }
    const root = await makeWorkspace(JSON.stringify({
      timing: 'closeout',
      repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 1_800_000, affected } },
    }))
    const resolved = await resolveWorkspaceVerifyConfig({ workspace: root, profile })
    assert.equal(resolved.source, 'workspace')
    assert.deepEqual(resolved.source === 'workspace' ? resolved.config.repos['repo-a']?.affected : undefined, affected)
    assert.equal(resolved.source === 'workspace' ? resolved.config.repos['repo-a']?.command : undefined, 'pnpm check')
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


function workspaceMarkdown(title: string, slots: readonly string[]): string {
  const rows = slots.length === 0
    ? '| — | — | — | — |'
    : slots.map(slot => `| \`${slot}\` | \`${slot}-repo\` | \`feature/${slot}\` | \`${slot}\` |`).join('\n')
  return `# ${title}

## 仓库工作树

| Worktree | 真实仓库 | 分支 | 目录 |
| --- | --- | --- | --- |
${rows}
`
}

async function withVerifyHome<T>(label: string, run: (home: string) => Promise<T>): Promise<T> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

interface VerifyFixture {
  root: string
  operations: ReturnType<typeof createWorkspaceOperations>
  main: Agent
}

/**
 * Build a real Workspace root, a plugin state record binding it to
 * `main-session`, and the real WorkspaceOperations over a minimal Host ctx.
 * Only the Host service container is a fake; the bound-Domain-Lead gate, the
 * slot read from WORKSPACE.md, and every config read/write are production code.
 */
async function verifyFixture(home: string, slots = ['repo-a', 'repo-b']): Promise<VerifyFixture> {
  const root = join(home, 'workspace')
  await mkdir(join(root, '.scratch'), { recursive: true })
  await writeFile(join(root, 'WORKSPACE.md'), workspaceMarkdown('Verify Config Test', slots), 'utf8')
  const canonical = await realpath(root)
  await mkdir(dirname(workspaceStatePath()), { recursive: true })
  await writeFile(workspaceStatePath(), `${JSON.stringify({
    version: 1,
    workspaces: {
      [canonical]: {
        root: canonical,
        title: 'Verify Config Test',
        initEligible: false,
        origin: 'imported',
        planningSessionId: 'main-session',
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
      },
    },
  })}\n`, 'utf8')
  const ctx = {
    logger: { warn() {} },
    agents: { get: () => undefined, list: () => [] },
    on: () => () => {},
    effect: () => () => {},
    workingDirectory: { get: () => canonical },
    workspaceRegistry: { list: () => [] },
  } as unknown as Context
  const operations = createWorkspaceOperations(ctx, new WorkspaceStore())
  const main = {
    id: 'main-session',
    session: { header: { id: 'main-session', origin: 'normal' } },
  } as unknown as Agent
  return { root: canonical, operations, main }
}

function agentWith(sessionId: string, origin: 'normal' | 'subagent'): Agent {
  return {
    id: sessionId,
    session: { header: { id: sessionId, origin } },
  } as unknown as Agent
}

describe('Workspace verification config writer and audit trail', () => {
  test('the audit path stays beside the config it records', () => {
    assert.equal(WORKSPACE_VERIFY_CONFIG_AUDIT_RELATIVE_PATH, '.scratch/verify-config-audit.jsonl')
    assert.equal(
      workspaceVerifyConfigAuditPath('/workspace/demo'),
      join('/workspace/demo', '.scratch', 'verify-config-audit.jsonl'),
    )
  })

  test('the bound Domain Lead writes, the read path sees it immediately, and the audit records before -> after / reason / who / when', async () => {
    await withVerifyHome('verify-config-write', async (home) => {
      const { root, operations, main } = await verifyFixture(home)
      assert.equal((await readWorkspaceVerifyConfig(root)).status, 'absent')

      const written = await operations.setVerifyConfig({
        agent: main,
        timing: 'closeout',
        repos: [
          { slot: 'repo-a', command: 'pnpm test -- a', timeoutMs: 12_000 },
          { slot: 'repo-b', command: 'mvn verify', timeoutMs: 22_000 },
        ],
        reason: '用户确认：每个仓库用自己的验证命令',
      })
      assert.equal(written.by, 'main-session')
      assert.match(written.at, /^\d{4}-\d{2}-\d{2}T/)
      assert.equal(written.reason, '用户确认：每个仓库用自己的验证命令')
      assert.equal(written.before, null)
      assert.deepEqual(written.config, {
        timing: 'closeout',
        repos: {
          'repo-a': { command: 'pnpm test -- a', timeoutMs: 12_000 },
          'repo-b': { command: 'mvn verify', timeoutMs: 22_000 },
        },
      })
      assert.equal(written.configPath, workspaceVerifyConfigPath(root))
      assert.equal(written.auditPath, workspaceVerifyConfigAuditPath(root))
      assert.match(written.message, /Updated Workspace verification config/)
      assert.match(written.message, /用户确认/)

      const read = await readWorkspaceVerifyConfig(root)
      assert.equal(read.status, 'valid')
      assert.deepEqual(read.status === 'valid' ? read.config : undefined, written.config)

      const onDisk = JSON.parse(await readFile(written.configPath, 'utf8')) as VerificationConfig
      assert.deepEqual(onDisk, written.config, 'the same read path parses the file just written')

      const audit = await readWorkspaceVerifyConfigAudit(root)
      assert.equal(audit.status, 'valid')
      assert.equal(audit.entries.length, 1)
      const [entry] = audit.entries
      assert.ok(entry)
      assert.equal(entry.before, null)
      assert.deepEqual(entry.after, written.config)
      assert.equal(entry.reason, '用户确认：每个仓库用自己的验证命令')
      assert.equal(entry.by, 'main-session')
      assert.equal(entry.at, written.at)

      const snapshot = await operations.readVerifyConfig({ agent: main })
      assert.equal(snapshot.status, 'valid')
      assert.deepEqual(snapshot.config, written.config)
      assert.equal(snapshot.audit.length, 1)
      assert.match(snapshot.message, /用户确认/)
      assert.match(snapshot.message, /main-session/)
      assert.match(snapshot.message, /Before: \(no file\)/)
      assert.match(snapshot.message, /"command":"mvn verify"/)
    })
  })

  test('partial writes keep the other slots and the timing, and each change appends a before -> after record', async () => {
    await withVerifyHome('verify-config-partial', async (home) => {
      const { root, operations, main } = await verifyFixture(home)
      const first = await operations.setVerifyConfig({
        agent: main,
        timing: 'closeout',
        repos: [
          { slot: 'repo-a', command: 'first-a', timeoutMs: 1_000 },
          { slot: 'repo-b', command: 'first-b', timeoutMs: 2_000 },
        ],
        reason: '首次确认',
      })
      const second = await operations.setVerifyConfig({
        agent: main,
        repos: [{ slot: 'repo-b', command: 'second-b', timeoutMs: 5_000 }],
        reason: '只更新 repo-b',
      })
      assert.deepEqual(second.before, first.config)
      assert.equal(second.config.timing, 'closeout', 'a slot-only update keeps the existing timing')
      assert.deepEqual(second.config.repos['repo-a'], first.config.repos['repo-a'])
      assert.deepEqual(second.config.repos['repo-b'], { command: 'second-b', timeoutMs: 5_000 })

      const third = await operations.setVerifyConfig({
        agent: main,
        timing: 'each',
        reason: '只更新 timing',
      })
      assert.equal(third.config.timing, 'each')
      assert.deepEqual(third.config.repos, second.config.repos, 'a timing-only update keeps every slot')
      assert.deepEqual(third.before, second.config)

      const audit = await readWorkspaceVerifyConfigAudit(root)
      assert.equal(audit.status, 'valid')
      assert.equal(audit.entries.length, 3)
      assert.deepEqual(audit.entries.map(entry => entry.before), [null, first.config, second.config])
      assert.deepEqual(audit.entries.map(entry => entry.after), [first.config, second.config, third.config])
      assert.deepEqual(audit.entries.map(entry => entry.reason), ['首次确认', '只更新 repo-b', '只更新 timing'])
      assert.deepEqual(audit.entries.map(entry => entry.by), ['main-session', 'main-session', 'main-session'])

      const snapshot = await operations.readVerifyConfig({ agent: main })
      assert.equal(snapshot.audit.length, 3)
      assert.equal((await readWorkspaceVerifyConfig(root)).status, 'valid')
    })
  })

  test('setup is written, read back, audited, and survives partial updates of command or timeoutMs', async () => {
    await withVerifyHome('verify-config-setup-write', async (home) => {
      const { root, operations, main } = await verifyFixture(home)
      const first = await operations.setVerifyConfig({
        agent: main,
        timing: 'closeout',
        repos: [{
          slot: 'repo-a',
          command: 'pnpm test',
          timeoutMs: 12_000,
          setup: 'pnpm install',
        }],
        reason: '用户确认：repo-a 的 setup 约定',
      })
      assert.equal(first.config.repos['repo-a']?.setup, 'pnpm install')
      assert.equal(first.config.repos['repo-a']?.command, 'pnpm test')
      const audit = await readWorkspaceVerifyConfigAudit(root)
      assert.equal(audit.status, 'valid')
      assert.equal(audit.entries[0]?.after.repos['repo-a']?.setup, 'pnpm install')
      assert.match(audit.entries[0]?.reason ?? '', /setup/)

      const snapshot = await operations.readVerifyConfig({ agent: main })
      assert.equal(snapshot.status, 'valid')
      assert.equal(snapshot.config?.repos['repo-a']?.setup, 'pnpm install')
      assert.match(snapshot.message, /setup/)
      assert.match(snapshot.message, /pnpm install/)

      // A setup-only row keeps the verification command and the timeout it had.
      const second = await operations.setVerifyConfig({
        agent: main,
        repos: [{ slot: 'repo-a', setup: 'mise install && pnpm install' }],
        reason: '用户确认：更新 setup 约定',
      })
      assert.equal(second.config.repos['repo-a']?.setup, 'mise install && pnpm install')
      assert.equal(second.config.repos['repo-a']?.command, 'pnpm test')
      assert.equal(second.config.repos['repo-a']?.timeoutMs, 12_000)

      // A command-only row keeps the confirmed setup convention.
      const third = await operations.setVerifyConfig({
        agent: main,
        repos: [{ slot: 'repo-a', command: 'pnpm check' }],
        reason: '用户确认：更新验证命令',
      })
      assert.equal(third.config.repos['repo-a']?.command, 'pnpm check')
      assert.equal(third.config.repos['repo-a']?.setup, 'mise install && pnpm install')
      assert.equal(third.config.repos['repo-a']?.timeoutMs, 12_000,
        'an omitted timeoutMs keeps the existing slot value')

      const fullAudit = await readWorkspaceVerifyConfigAudit(root)
      assert.equal(fullAudit.status, 'valid')
      assert.equal(fullAudit.entries.length, 3)
      assert.deepEqual(fullAudit.entries.map(entry => entry.after.repos['repo-a']?.setup), [
        'pnpm install',
        'mise install && pnpm install',
        'mise install && pnpm install',
      ])
      assert.deepEqual(fullAudit.entries.map(entry => entry.before?.repos['repo-a']?.setup), [
        undefined,
        'pnpm install',
        'mise install && pnpm install',
      ])
    })
  })

  test('setup can be written for a slot without a verification command; with no profile command it resolves as unconfigured', async () => {
    await withVerifyHome('verify-config-setup-only', async (home) => {
      const { root, operations, main } = await verifyFixture(home)
      const written = await operations.setVerifyConfig({
        agent: main,
        repos: [{ slot: 'repo-b', setup: 'uv sync' }],
        reason: '用户确认：先记下 setup',
      })
      assert.equal(written.config.repos['repo-b']?.setup, 'uv sync')
      assert.equal(written.config.repos['repo-b']?.command, undefined)
      const read = await readWorkspaceVerifyConfig(root)
      assert.equal(read.status, 'valid')
      assert.equal(read.status === 'valid' ? read.config.repos['repo-b']?.setup : undefined, 'uv sync')

      const emptyProfile: VerificationConfig = { timing: 'each', repos: {} }
      const resolved = await resolveWorkspaceVerifyConfig({
        workspace: root,
        profile: emptyProfile,
      })
      assert.equal(resolved.source, 'profile',
        'a setup-only file does not suppress the profile fallback when there is no Workspace command')
      if (resolved.source !== 'profile') throw new Error('expected the profile fallback')
      assert.deepEqual(resolved.config, emptyProfile)
      assert.equal(resolved.config.repos['repo-b'], undefined)

      const visibility = await readWorkspaceVerifyVisibility({ workspace: root, profile: emptyProfile })
      assert.equal(visibility.status, 'unconfigured')
      assert.equal(visibility.unconfigured, true)
    })
  })

  test('an omitted timeoutMs takes the read-path default, exactly like the parser', async () => {
    await withVerifyHome('verify-config-default-timeout', async (home) => {
      const { root, operations, main } = await verifyFixture(home)
      const written = await operations.setVerifyConfig({
        agent: main,
        repos: [{ slot: 'repo-a', command: 'pnpm test' }],
        reason: '默认超时',
      })
      assert.deepEqual(written.config.repos['repo-a'], {
        command: 'pnpm test',
        timeoutMs: DEFAULT_VERIFY_TIMEOUT_MS,
      })
      const read = await readWorkspaceVerifyConfig(root)
      assert.equal(read.status, 'valid')
      assert.deepEqual(read.status === 'valid' ? read.config : undefined, written.config)
    })
  })

  test('invalid input is refused with a readable reason and writes nothing', async () => {
    await withVerifyHome('verify-config-invalid', async (home) => {
      const { root, operations, main } = await verifyFixture(home)
      const cases: Array<{ input: Omit<SetWorkspaceVerifyConfigInput, 'agent'>; expected: RegExp }> = [
        {
          input: { repos: [{ slot: 'repo-a', command: 'pnpm test', timeoutMs: 0 }], reason: 'x' },
          expected: /slot "repo-a" needs a positive number timeoutMs/,
        },
        {
          input: { repos: [{ slot: 'repo-a', command: 'pnpm test', timeoutMs: -5 }], reason: 'x' },
          expected: /slot "repo-a" needs a positive number timeoutMs/,
        },
        {
          input: { repos: [{ slot: 'repo-a', command: '   ', timeoutMs: 10 }], reason: 'x' },
          expected: /slot "repo-a" needs a non-empty string command/,
        },
        {
          input: { repos: [{ slot: 'ghost', command: 'pnpm test', timeoutMs: 10 }], reason: 'x' },
          expected: /unknown repository slot "ghost"[\s\S]*Listed slots: "repo-a", "repo-b"/,
        },
        { input: { timing: 'closeout', reason: '   ' }, expected: /"reason" is required/ },
        { input: { reason: 'nothing' }, expected: /nothing to change/ },
        {
          input: {
            repos: [
              { slot: 'repo-a', command: 'one', timeoutMs: 10 },
              { slot: 'repo-a', command: 'two', timeoutMs: 20 },
            ],
            reason: 'x',
          },
          expected: /duplicate repository slot "repo-a"/,
        },
      ]
      for (const { input, expected } of cases) {
        await assert.rejects(
          () => operations.setVerifyConfig({ agent: main, ...input }),
          (error: unknown) => {
            assert.ok(error instanceof Error)
            assert.equal((error as { code?: string }).code, 'invalid-request')
            assert.match(error.message, expected)
            return true
          },
        )
      }
      assert.equal((await readWorkspaceVerifyConfig(root)).status, 'absent', 'nothing was written')
      const audit = await readWorkspaceVerifyConfigAudit(root)
      assert.equal(audit.status, 'absent', 'no audit record was appended')
    })
  })

  test('a present-but-invalid config is refused rather than silently overwritten', async () => {
    await withVerifyHome('verify-config-existing-invalid', async (home) => {
      const { root, operations, main } = await verifyFixture(home)
      await mkdir(dirname(workspaceVerifyConfigPath(root)), { recursive: true })
      await writeFile(workspaceVerifyConfigPath(root), '{ not json', 'utf8')
      await assert.rejects(
        () => operations.setVerifyConfig({ agent: main, timing: 'each', reason: 'x' }),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.match(error.message, /existing file .* is invalid[\s\S]*not valid JSON/)
          return true
        },
      )
      assert.equal(await readFile(workspaceVerifyConfigPath(root), 'utf8'), '{ not json')
      assert.equal((await readWorkspaceVerifyConfigAudit(root)).status, 'absent')
    })
  })

  test('a Session without permission cannot write, read, or create an audit record', async () => {
    await withVerifyHome('verify-config-unauthorized', async (home) => {
      const { root, operations, main } = await verifyFixture(home)
      const intruder = agentWith('intruder-session', 'normal')
      await assert.rejects(
        () => operations.setVerifyConfig({ agent: intruder, timing: 'each', reason: 'x' }),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.equal((error as { code?: string }).code, 'not-main-session')
          assert.match(error.message, /bound to Domain Lead main-session, not intruder-session/)
          return true
        },
      )
      assert.equal((await readWorkspaceVerifyConfig(root)).status, 'absent')
      assert.equal((await readWorkspaceVerifyConfigAudit(root)).status, 'absent')

      const worker = agentWith('worker-session', 'subagent')
      await assert.rejects(
        () => operations.setVerifyConfig({ agent: worker, timing: 'each', reason: 'x' }),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.equal((error as { code?: string }).code, 'worker-not-eligible')
          assert.match(error.message, /Worker \(subagent-origin\) Sessions/)
          return true
        },
      )
      assert.equal((await readWorkspaceVerifyConfig(root)).status, 'absent')
      assert.equal((await readWorkspaceVerifyConfigAudit(root)).status, 'absent')

      await assert.rejects(
        () => operations.readVerifyConfig({ agent: intruder }),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.equal((error as { code?: string }).code, 'not-main-session')
          return true
        },
      )
      const allowed = await operations.readVerifyConfig({ agent: main })
      assert.equal(allowed.status, 'absent')
    })
  })

  test('the profile materialization only carries profile commands for Workspace slots', () => {
    const profile: VerificationConfig = {
      timing: 'closeout',
      repos: {
        'repo-a': { command: 'profile-a', timeoutMs: 1111 },
        ghost: { command: 'ghost-command', timeoutMs: 2222 },
      },
    }
    assert.deepEqual(materializeProfileVerifyConfigUpdate({ profile, slots: ['repo-a', 'repo-b'] }), {
      timing: 'closeout',
      repos: [{ slot: 'repo-a', command: 'profile-a', timeoutMs: 1111 }],
    }, 'only profile slots listed by this Workspace are materialized')
    assert.equal(materializeProfileVerifyConfigUpdate({ profile: undefined, slots: ['repo-a'] }), undefined)
    assert.equal(materializeProfileVerifyConfigUpdate({
      profile: { timing: 'closeout', repos: { ghost: { command: 'ghost-command', timeoutMs: 1 } } },
      slots: ['repo-a'],
    }), undefined, 'a profile that covers no Workspace slot leaves the init write unchanged')
    assert.equal(materializeProfileVerifyConfigUpdate({
      profile: { timing: 'closeout', repos: { 'repo-a': { command: '   ', timeoutMs: 1 } } },
      slots: ['repo-a'],
    }), undefined, 'a profile entry without an executable command is not materialized')
  })

  test('an init confirmation over a partially covering profile materializes its command and timing', async () => {
    await withVerifyHome('verify-config-partial-profile-init', async (home) => {
      const { root } = await verifyFixture(home)
      const partialProfile: VerificationConfig = {
        timing: 'closeout',
        repos: { 'repo-a': { command: 'profile-a', timeoutMs: 1111 } },
      }
      const slots = ['repo-a', 'repo-b']
      // Init asks only repo-b (repo-a is covered by the profile) and writes
      // the human-confirmed command together with the profile materialization.
      const materialized = materializeProfileVerifyConfigUpdate({ profile: partialProfile, slots })
      assert.deepEqual(materialized, {
        timing: 'closeout',
        repos: [{ slot: 'repo-a', command: 'profile-a', timeoutMs: 1111 }],
      })

      const updated = await applyWorkspaceVerifyConfigUpdate({
        workspace: root,
        allowedSlots: slots,
        ...(materialized?.timing === undefined ? {} : { timing: materialized.timing }),
        repos: [
          ...(materialized?.repos ?? []),
          { slot: 'repo-b', command: 'human-b' },
        ],
        reason: 'workspace-init: the human confirmed verification command',
        by: 'main-session',
      })
      if (!updated.ok) throw new Error(updated.error)
      assert.equal(updated.ok, true)
      assert.equal(updated.after.timing, 'closeout')
      assert.deepEqual(updated.after.repos['repo-a'], { command: 'profile-a', timeoutMs: 1111 })
      assert.equal(updated.after.repos['repo-b']?.command, 'human-b')

      const onDisk = await readWorkspaceVerifyConfig(root)
      assert.equal(onDisk.status, 'valid')
      if (onDisk.status !== 'valid') throw new Error('expected a written config')
      assert.deepEqual(onDisk.config, updated.after)

      const resolved = await resolveWorkspaceVerifyConfig({ workspace: root, profile: partialProfile })
      assert.equal(resolved.source, 'workspace',
        'the command-bearing Workspace file is authoritative after the init write')
      if (resolved.source !== 'workspace') throw new Error('expected the written Workspace file to win')
      assert.equal(resolved.config.timing, 'closeout')
      assert.deepEqual(resolved.config.repos['repo-a'], { command: 'profile-a', timeoutMs: 1111 },
        'the previously effective profile command and timeoutMs stay effective')
      assert.equal(resolved.config.repos['repo-b']?.command, 'human-b')
    })
  })

  test('a partial update keeps the existing affected selection and accepts a new one, audited', async () => {
    const root = await makeWorkspace()
    const affected = {
      command: 'pnpm run test:affected -- {tests}',
      timeoutMs: 300_000,
      map: { 'src/task-verification.ts': ['test/task-verification.test.ts'] },
    }
    const first = await applyWorkspaceVerifyConfigUpdate({
      workspace: root,
      allowedSlots: ['repo-a'],
      by: 'main-session',
      reason: 'human confirmed the affected mapping',
      repos: [{ slot: 'repo-a', command: 'pnpm check', timeoutMs: 1_800_000, affected }],
    })
    assert.equal(first.ok, true)
    if (!first.ok) return
    assert.deepEqual(first.after.repos['repo-a']?.affected, affected)

    const second = await applyWorkspaceVerifyConfigUpdate({
      workspace: root,
      allowedSlots: ['repo-a'],
      by: 'main-session',
      reason: 'only the command changed',
      repos: [{ slot: 'repo-a', command: 'pnpm check --new' }],
    })
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.after.repos['repo-a']?.command, 'pnpm check --new')
    assert.deepEqual(second.after.repos['repo-a']?.affected, affected,
      'a command-only partial update keeps the affected selection')

    const audit = await readWorkspaceVerifyConfigAudit(root)
    assert.equal(audit.status, 'valid')
    assert.equal(audit.entries.length, 2)
    assert.deepEqual(audit.entries[0]?.after.repos['repo-a']?.affected, affected)
    assert.deepEqual(audit.entries[1]?.after.repos['repo-a']?.affected, affected)
  })
})

async function makeRepoWorkspace(slots: Record<string, Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'workspace-verify-probe-'))
  for (const [slot, files] of Object.entries(slots)) {
    await mkdir(join(root, slot), { recursive: true })
    for (const [relative, content] of Object.entries(files)) {
      const path = join(root, slot, relative)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content, 'utf8')
    }
  }
  return root
}

describe('Workspace verification candidate probe', () => {
  test('reads full-verification and related-test candidates from package.json scripts', async () => {
    const root = await makeRepoWorkspace({
      api: {
        'package.json': JSON.stringify({
          scripts: { dev: 'vite', check: 'tsc && node --test', 'test:unit': 'node --test', build: 'tsc' },
        }),
        'pnpm-lock.yaml': 'lockfileVersion: 9\n',
      },
    })
    const [probe] = await probeWorkspaceVerifyCandidates({ workspace: root, slots: ['api'] })
    assert.ok(probe)
    assert.deepEqual(probe.candidates.map(candidate => candidate.command), [
      'pnpm run check',
      'pnpm run test:unit',
      'pnpm run build',
    ])
    assert.equal(probe.candidates[0]?.source, 'package.json')
    assert.equal(probe.candidates[0]?.origin, 'scripts.check')
    assert.deepEqual(probe.candidates.filter(candidate => candidate.tests).map(candidate => candidate.command), [
      'pnpm run test:unit',
    ])
    assert.deepEqual(probe.readFiles, ['package.json'])
    assert.deepEqual(probe.notes, [])
    assert.ok(!probe.candidates.some(candidate => candidate.command.includes('dev')), 'a dev server is not verification')
  })

  test('uses the package manager named by the repository lockfile', async () => {
    const root = await makeRepoWorkspace({
      npmrepo: {
        'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
        'package-lock.json': '{}',
      },
    })
    const [probe] = await probeWorkspaceVerifyCandidates({ workspace: root, slots: ['npmrepo'] })
    assert.equal(probe.candidates[0]?.command, 'npm run test')
    assert.equal(probe.candidates[0]?.tests, true)
  })

  test('reads candidates from a Makefile, CI configuration and README and de-duplicates them', async () => {
    const root = await makeRepoWorkspace({
      web: {
        Makefile: 'verify:\n\techo verify\ntest:\n\techo test\nserve:\n\techo serve\n',
        '.github/workflows/ci.yml': 'jobs:\n  test:\n    steps:\n      - run: pnpm install --frozen-lockfile\n'
          + '      - run: pnpm run verify\n      - run: |\n          echo hello\n          pnpm check\n',
        'README.md': '# Web\n\nRun `make verify` or pnpm run verify before opening a PR.\n',
      },
    })
    const [probe] = await probeWorkspaceVerifyCandidates({ workspace: root, slots: ['web'] })
    assert.deepEqual(probe.candidates.map(candidate => candidate.command), [
      'make verify',
      'make test',
      'pnpm run verify',
      'pnpm check',
    ])
    assert.equal(probe.candidates[0]?.source, 'Makefile')
    assert.equal(probe.candidates[2]?.source, '.github/workflows/ci.yml')
    assert.equal(probe.candidates[2]?.origin, 'line 5')
    assert.equal(probe.candidates[3]?.origin, 'line 8')
    assert.deepEqual(probe.readFiles, ['Makefile', '.github/workflows/ci.yml', 'README.md'])
    assert.ok(probe.candidates.some(candidate => candidate.tests && candidate.command === 'make test'))
    assert.ok(!probe.candidates.some(candidate => candidate.command.includes('install')))
  })

  test('reports no candidates when no verification command is found, without inventing one', async () => {
    const root = await makeRepoWorkspace({
      docs: {
        'README.md': '# Docs\n\nThis repository only holds prose.\n',
        'package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
      },
    })
    const [probe] = await probeWorkspaceVerifyCandidates({ workspace: root, slots: ['docs'] })
    assert.deepEqual(probe.candidates, [])
    assert.deepEqual(probe.readFiles, ['package.json', 'README.md'])
  })

  test('a malformed package.json, a missing directory and an unsafe slot are reported instead of guessed', async () => {
    const root = await makeRepoWorkspace({ broken: { 'package.json': '{ not json' } })
    const probes = await probeWorkspaceVerifyCandidates({
      workspace: root,
      slots: ['broken', 'missing', '../outside'],
    })
    assert.deepEqual(probes[0]?.candidates, [])
    assert.match(probes[0]?.notes.join(' ') ?? '', /not valid JSON/)
    assert.deepEqual(probes[1]?.candidates, [])
    assert.match(probes[1]?.notes.join(' ') ?? '', /could not be read/)
    assert.deepEqual(probes[2]?.candidates, [])
    assert.match(probes[2]?.notes.join(' ') ?? '', /not a safe directory name/)
  })

  test('keeps candidate order stable, de-duplicated and capped', async () => {
    const scripts: Record<string, string> = {}
    for (const name of ['check', 'verify', 'validate', 'ci', 'all', 'test', 'build', 'lint']) {
      scripts[name] = 'echo ok'
    }
    const root = await makeRepoWorkspace({
      api: {
        'package.json': JSON.stringify({ scripts }),
        'README.md': 'Run `pnpm run check` and `pnpm run verify`.\n',
      },
    })
    const [probe] = await probeWorkspaceVerifyCandidates({ workspace: root, slots: ['api'] })
    assert.equal(probe.candidates.length, MAX_VERIFY_CANDIDATES)
    assert.equal(new Set(probe.candidates.map(candidate => candidate.command)).size, MAX_VERIFY_CANDIDATES)
    assert.equal(probe.candidates[0]?.command, 'pnpm run check')
    assert.match(probe.notes.join(' '), /not offered/)
  })
})


describe('Workspace environment setup candidate probe', () => {
  test('reads setup candidates from .mise.toml, uv.lock, pyproject.toml, packageManager and local dev docs', async () => {
    const root = await makeRepoWorkspace({
      api: {
        '.mise.toml': '[tools]\nnode = "24.15.0"\npnpm = "11.5.1"\n\n[tasks.setup]\nrun = "pnpm install"\n',
        'package.json': JSON.stringify({ packageManager: 'pnpm@11.5.1' }),
        'README.md': '# API\n\n```bash\nmise install\npnpm install\npnpm check\n```\n',
        '.agents/skills/local-dev-validation/SKILL.md': '# Local dev\n\n```bash\nmise exec -- uv venv .venv --python 3.9.25\nuv pip install -r requirements.txt\n```\n',
      },
      worker: {
        'uv.lock': 'version = 1\n',
        'pyproject.toml': '[project]\nname = "worker"\n',
      },
      poetry: {
        'pyproject.toml': '[tool.poetry]\nname = "poetry"\n',
      },
    })
    const probes = await probeWorkspaceSetupCandidates({
      workspace: root,
      slots: ['api', 'worker', 'poetry'],
    })
    const api = probes[0]
    assert.ok(api)
    assert.deepEqual(api.candidates.map(candidate => candidate.command), [
      'mise install',
      'mise run setup',
      'pnpm install',
      'mise exec -- uv venv .venv --python 3.9.25',
      'uv pip install -r requirements.txt',
    ])
    assert.equal(api.candidates[0]?.source, '.mise.toml')
    assert.equal(api.candidates[0]?.origin, '[tools]')
    assert.equal(api.candidates[1]?.origin, 'tasks.setup')
    assert.equal(api.candidates[2]?.origin, 'packageManager')
    assert.equal(api.candidates[2]?.source, 'package.json')
    assert.equal(api.candidates[3]?.source, '.agents/skills/local-dev-validation/SKILL.md')
    assert.match(api.candidates[3]?.origin ?? '', /line \d+/)
    assert.ok(api.readFiles.includes('.mise.toml'))
    assert.ok(api.readFiles.includes('package.json'))
    assert.ok(api.readFiles.includes('README.md'))
    assert.ok(api.readFiles.includes('.agents/skills/local-dev-validation/SKILL.md'))
    assert.ok(!api.candidates.some(candidate => candidate.command.includes('check')),
      'a verification command is not a setup candidate')

    assert.deepEqual(probes[1]?.candidates.map(candidate => candidate.command), ['uv sync'])
    assert.equal(probes[1]?.candidates[0]?.source, 'uv.lock')
    assert.deepEqual(probes[2]?.candidates.map(candidate => candidate.command), ['poetry install'])
    assert.equal(probes[2]?.candidates[0]?.origin, '[tool.poetry]')
  })

  test('reports no setup candidates when nothing is detected, without inventing one', async () => {
    const root = await makeRepoWorkspace({
      docs: {
        'README.md': '# Docs\n\nThis repository only holds prose.\n',
        'package.json': JSON.stringify({ scripts: { check: 'node --test' } }),
      },
    })
    const [probe] = await probeWorkspaceSetupCandidates({ workspace: root, slots: ['docs'] })
    assert.deepEqual(probe?.candidates, [])
    assert.ok(probe?.readFiles.includes('README.md'))
    assert.ok(probe?.readFiles.includes('package.json'))
  })

  test('reports malformed package.json and a missing directory instead of guessing', async () => {
    const root = await makeRepoWorkspace({
      broken: { 'package.json': '{ not json' },
      odd: { 'package.json': JSON.stringify({ packageManager: 'cargo@1.0.0' }) },
    })
    const probes = await probeWorkspaceSetupCandidates({
      workspace: root,
      slots: ['broken', 'odd', 'missing', '../outside'],
    })
    assert.deepEqual(probes[0]?.candidates, [])
    assert.match(probes[0]?.notes.join(' ') ?? '', /not valid JSON/)
    assert.deepEqual(probes[1]?.candidates, [])
    assert.match(probes[1]?.notes.join(' ') ?? '', /not a recognised package manager/)
    assert.deepEqual(probes[2]?.candidates, [])
    assert.match(probes[2]?.notes.join(' ') ?? '', /could not be read/)
    assert.deepEqual(probes[3]?.candidates, [])
    assert.match(probes[3]?.notes.join(' ') ?? '', /not a safe directory name/)
  })

  test('deduplicates setup candidates and caps how many are offered', async () => {
    const doc = [
      '# Dev',
      '',
      '```bash',
      'mise install',
      'pnpm install',
      'uv sync',
      'uv venv .venv',
      'pip install -r requirements.txt',
      'python -m venv .venv',
      'poetry install',
      'make setup',
      '```',
      '',
    ].join('\n')
    const root = await makeRepoWorkspace({
      api: {
        'README.md': doc,
        'CONTRIBUTING.md': 'Run `mise install` first.\n',
      },
    })
    const [probe] = await probeWorkspaceSetupCandidates({ workspace: root, slots: ['api'] })
    assert.equal(probe?.candidates.length, MAX_SETUP_CANDIDATES)
    assert.equal(new Set(probe?.candidates.map(candidate => candidate.command)).size, MAX_SETUP_CANDIDATES)
    assert.match(probe?.notes.join(' ') ?? '', /not offered/)
    assert.equal(probe?.candidates.filter(candidate => candidate.command === 'mise install').length, 1)
  })
})
