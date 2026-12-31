import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
  createWorkbenchWorkspace,
} from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const INIT_TOOL = 'superagent_init'
// A profile that covers only one of the two repository slots (repo-a).
const PARTIAL_PROFILE = {
  timing: 'closeout',
  repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 123_456 } },
}

let host
let ctx
let pluginModule
let adapterDispose
let verifyConfigModule
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  verifyConfigModule = await import(
    pathToFileURL(join(host.workspace, 'lib', 'workspace-verify-config.js')).href
  )
  await ctx.plugin(pluginModule, pluginModule.Config({ verify: PARTIAL_PROFILE }))
  // Import resolves and binds a Domain Lead whose queued handover prompt runs
  // the profile's fake model, so the fake adapter must answer instead of
  // leaving a failing turn behind.
  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  class ScriptedAdapter extends LlmAdapter {
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'acknowledged' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'acknowledged' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  adapterDispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
})

after(async () => {
  adapterDispose?.()
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function newAgent(sessionId, cwd) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  handles.push(handle)
  return handle.agent
}

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

/** Import a fresh two-slot Workspace and return its bound Domain Lead. */
async function twoSlotWorkspace(label) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const root = join(base, 'feat-verify-config')
  await createWorkbenchWorkspace(root, {
    title: `Verify Config Host Test ${label}`,
    v2: true,
    repos: [
      { slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/verify-config-a' },
      { slot: 'repo-b', main: join(base, 'repo-b-main'), branch: 'feature/verify-config-b' },
    ],
  })
  const canonical = await realpath(root)
  const initiator = await newAgent(`${label}-initiator`, base)
  const imported = await callTool(ctx, initiator, WORKSPACE_TOOL, { action: 'import', path: root })
  assert.equal(imported.isError, false, imported.text)
  const listed = await callPanel(ctx, initiator, { action: 'list' })
  assert.equal(listed.ok, true, listed.text)
  const record = listed.value.workspaces.find(row => row.root === canonical)
  assert.ok(record?.planningSessionId, 'the imported Workspace has a live Domain Lead')
  const lead = ctx.agents.get(record.planningSessionId)
  assert.ok(lead, `the Domain Lead ${record.planningSessionId} is live`)
  await waitIdle(lead)
  assert.equal(ctx.workingDirectory.get(lead.session), canonical)
  return {
    root: canonical,
    lead,
    configPath: join(canonical, '.scratch', 'verify-config.json'),
    auditPath: join(canonical, '.scratch', 'verify-config-audit.jsonl'),
  }
}

function expectedConfig(commandA, timeoutA, commandB, timeoutB, timing = 'closeout') {
  return {
    timing,
    repos: {
      'repo-a': { command: commandA, timeoutMs: timeoutA },
      'repo-b': { command: commandB, timeoutMs: timeoutB },
    },
  }
}

test('the Domain Lead Host action writes verify-config.json, the 01 read path sees it immediately, and the audit trail is readable', async () => {
  const fixture = await twoSlotWorkspace('verify-config-write')
  const { lead, root, configPath, auditPath } = fixture

  const initial = await callTool(ctx, lead, WORKSPACE_TOOL, { action: 'get-verify-config' })
  assert.equal(initial.isError, false, initial.text)
  assert.equal(initial.result.value.verifyConfigStatus, 'absent')
  assert.deepEqual(initial.result.value.verifyConfigAudit, [])
  assert.match(initial.text, /not set/i)

  const reason = '用户确认：每个仓库用自己的验证命令'
  const written = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    timing: 'closeout',
    repos: [
      { slot: 'repo-a', command: 'pnpm test -- a', timeoutMs: 12_000 },
      { slot: 'repo-b', command: 'mvn verify', timeoutMs: 22_000 },
    ],
    reason,
  })
  assert.equal(written.isError, false, written.text)
  const config = expectedConfig('pnpm test -- a', 12_000, 'mvn verify', 22_000)
  assert.deepEqual(written.result.value.verifyConfig, config)
  assert.equal(written.result.value.verifyConfigStatus, 'valid')
  assert.equal(written.result.value.verifyConfigAudit.length, 1)
  assert.ok(written.result.value.verifyConfigAudit[0].includes(reason))
  assert.match(written.text, /Updated Workspace verification config/)
  assert.match(written.text, /Before: \(no file\)/)
  assert.match(written.text, /"command":"mvn verify"/)

  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), config)
  assert.equal(await pathExists(auditPath), true)

  // 01's read path is the same helper the verification gate / run loop uses:
  // it parses the file just written and reports the new values immediately.
  const read = await verifyConfigModule.readWorkspaceVerifyConfig(root)
  assert.equal(read.status, 'valid')
  assert.deepEqual(read.config, config)
  const resolved = await verifyConfigModule.resolveWorkspaceVerifyConfig({
    workspace: root,
    profile: { timing: 'each', repos: { stale: { command: 'profile command', timeoutMs: 1 } } },
  })
  assert.equal(resolved.source, 'workspace')
  assert.deepEqual(resolved.config, config)
  assert.equal(resolved.config.repos.stale, undefined)

  const auditRead = await verifyConfigModule.readWorkspaceVerifyConfigAudit(root)
  assert.equal(auditRead.status, 'valid')
  assert.equal(auditRead.entries.length, 1)
  const [entry] = auditRead.entries
  assert.equal(entry.before, null)
  assert.deepEqual(entry.after, config)
  assert.equal(entry.reason, reason)
  assert.equal(entry.by, String(lead.session.header.id))
  assert.match(entry.at, /^\d{4}-\d{2}-\d{2}T/)

  const after = await callTool(ctx, lead, WORKSPACE_TOOL, { action: 'get-verify-config' })
  assert.equal(after.isError, false, after.text)
  assert.equal(after.result.value.verifyConfigStatus, 'valid')
  assert.deepEqual(after.result.value.verifyConfig, config)
  assert.equal(after.result.value.verifyConfigAudit.length, 1)
  assert.ok(after.result.value.verifyConfigAudit[0].includes(reason))
  assert.ok(after.result.value.verifyConfigAudit[0].includes(String(lead.session.header.id)))
  assert.ok(after.result.value.verifyConfigAudit[0].includes('"timing":"closeout"'))
  assert.match(after.text, /Verification-config audit trail/)

  // A slot-only write keeps timing and the other slot; a timing-only write
  // keeps every slot. Every change appends one before -> after audit record.
  const second = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-b', command: 'mvn verify -q', timeoutMs: 4_321 }],
    reason: '用户确认：只更新 repo-b',
  })
  assert.equal(second.isError, false, second.text)
  const afterSlot = expectedConfig('pnpm test -- a', 12_000, 'mvn verify -q', 4_321)
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), afterSlot)
  assert.deepEqual(second.result.value.verifyConfig, afterSlot)

  const third = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    timing: 'each',
    reason: '用户确认：只更新 timing',
  })
  assert.equal(third.isError, false, third.text)
  const afterTiming = expectedConfig('pnpm test -- a', 12_000, 'mvn verify -q', 4_321, 'each')
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), afterTiming)
  assert.deepEqual((await verifyConfigModule.readWorkspaceVerifyConfig(root)).config, afterTiming)

  const allAudit = await verifyConfigModule.readWorkspaceVerifyConfigAudit(root)
  assert.equal(allAudit.status, 'valid')
  assert.equal(allAudit.entries.length, 3)
  assert.deepEqual(allAudit.entries.map(row => row.reason), [
    reason,
    '用户确认：只更新 repo-b',
    '用户确认：只更新 timing',
  ])
  assert.deepEqual(allAudit.entries.map(row => row.before), [null, config, afterSlot])
  assert.deepEqual(allAudit.entries.map(row => row.after), [config, afterSlot, afterTiming])
  for (const row of allAudit.entries) {
    assert.equal(row.by, String(lead.session.header.id))
    assert.match(row.at, /^\d{4}-\d{2}-\d{2}T/)
  }
})

test('invalid verify-config input is refused readably and an unauthorized Session cannot write', async () => {
  const fixture = await twoSlotWorkspace('verify-config-refused')
  const { lead, root, configPath, auditPath } = fixture

  const cases = [
    {
      args: { repos: [{ slot: 'repo-a', command: 'pnpm test', timeoutMs: 0 }], reason: 'x' },
      expected: /slot "repo-a" needs a positive number timeoutMs/,
    },
    {
      args: { repos: [{ slot: 'repo-a', command: 'pnpm test', timeoutMs: -5 }], reason: 'x' },
      expected: /slot "repo-a" needs a positive number timeoutMs/,
    },
    {
      args: { repos: [{ slot: 'repo-a', command: '   ', timeoutMs: 10 }], reason: 'x' },
      expected: /slot "repo-a" needs a non-empty string command/,
    },
    {
      args: { repos: [{ slot: 'ghost', command: 'pnpm test', timeoutMs: 10 }], reason: 'x' },
      expected: /unknown repository slot "ghost"[\s\S]*"repo-a"[\s\S]*"repo-b"/,
    },
    { args: { timing: 'closeout' }, expected: /"reason" is required/ },
    { args: { reason: 'nothing' }, expected: /nothing to change/ },
    {
      args: { repos: [{ slot: 'repo-a', command: 'pnpm test', timeoutMs: 10, affected: { command: '   ' } }], reason: 'x' },
      expected: /"affected" needs a non-empty string command/,
    },
    {
      args: { repos: [{ slot: 'repo-a', command: 'pnpm test', timeoutMs: 10, affected: { command: 'pnpm test', map: { 'src/x.ts': [] } } }], reason: 'x' },
      expected: /"affected"\.map entry for pattern "src\/x\.ts" must be a non-empty array/,
    },
  ]
  for (const { args, expected } of cases) {
    const refused = await callTool(ctx, lead, WORKSPACE_TOOL, { action: 'set-verify-config', ...args })
    assert.equal(refused.isError, true, refused.text)
    assert.match(refused.text, expected)
  }
  assert.equal(await pathExists(configPath), false, 'no refused call wrote the config')
  assert.equal(await pathExists(auditPath), false, 'no refused call appended an audit record')

  const accepted = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    timing: 'each',
    repos: [{ slot: 'repo-a', command: 'pnpm test', timeoutMs: 9_999 }],
    reason: '用户确认：先写一个合法配置',
  })
  assert.equal(accepted.isError, false, accepted.text)
  const beforeIntruder = await readFile(configPath, 'utf8')
  const auditBeforeIntruder = await readFile(auditPath, 'utf8')

  // Same Workspace cwd, but a different Session: not the bound Domain Lead.
  const intruder = await newAgent('verify-config-intruder', root)
  const refusedWrite = await callTool(ctx, intruder, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    timing: 'closeout',
    reason: '无权会话尝试写入',
  })
  assert.equal(refusedWrite.isError, true, refusedWrite.text)
  assert.match(refusedWrite.text, /not-main-session/)
  assert.match(refusedWrite.text, /bound to Domain Lead/)

  const refusedRead = await callTool(ctx, intruder, WORKSPACE_TOOL, { action: 'get-verify-config' })
  assert.equal(refusedRead.isError, true, refusedRead.text)
  assert.match(refusedRead.text, /not-main-session/)

  assert.equal(await readFile(configPath, 'utf8'), beforeIntruder, 'the unauthorized call changed nothing')
  assert.equal(await readFile(auditPath, 'utf8'), auditBeforeIntruder, 'the unauthorized call appended no record')
})

test('set-verify-config writes the optional setup convention, get-verify-config reads it back, and partial updates keep it in the audit trail', async () => {
  const fixture = await twoSlotWorkspace('verify-config-setup')
  const { lead, root, configPath, auditPath } = fixture

  const written = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    timing: 'closeout',
    repos: [
      { slot: 'repo-a', command: 'pnpm test -- a', timeoutMs: 12_000, setup: 'pnpm install' },
      { slot: 'repo-b', command: 'mvn verify', timeoutMs: 22_000 },
    ],
    reason: '用户确认：repo-a 的 setup 约定',
  })
  assert.equal(written.isError, false, written.text)
  assert.equal(written.result.value.verifyConfig.repos['repo-a'].setup, 'pnpm install')
  assert.equal('setup' in written.result.value.verifyConfig.repos['repo-b'], false,
    'a slot without a confirmed setup keeps the old shape')
  assert.match(written.result.value.verifyConfigAudit[0], /"setup":"pnpm install"/)

  const read = await callTool(ctx, lead, WORKSPACE_TOOL, { action: 'get-verify-config' })
  assert.equal(read.isError, false, read.text)
  assert.equal(read.result.value.verifyConfig.repos['repo-a'].setup, 'pnpm install')
  assert.equal(read.result.value.verifyConfig.repos['repo-a'].command, 'pnpm test -- a')
  assert.match(read.text, /setup/)

  const onDisk = JSON.parse(await readFile(configPath, 'utf8'))
  assert.equal(onDisk.repos['repo-a'].setup, 'pnpm install')

  // A setup-only row keeps the command and timeoutMs of that slot.
  const second = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-a', setup: 'mise install && pnpm install' }],
    reason: '用户确认：只更新 repo-a 的 setup',
  })
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.verifyConfig.repos['repo-a'].setup, 'mise install && pnpm install')
  assert.equal(second.result.value.verifyConfig.repos['repo-a'].command, 'pnpm test -- a')
  assert.equal(second.result.value.verifyConfig.repos['repo-a'].timeoutMs, 12_000)

  // A command-only row keeps the already confirmed setup.
  const third = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-a', command: 'pnpm check', timeoutMs: 9_000 }],
    reason: '用户确认：只更新 repo-a 的验证命令',
  })
  assert.equal(third.isError, false, third.text)
  assert.equal(third.result.value.verifyConfig.repos['repo-a'].command, 'pnpm check')
  assert.equal(third.result.value.verifyConfig.repos['repo-a'].setup, 'mise install && pnpm install')
  assert.deepEqual(third.result.value.verifyConfig.repos['repo-b'], {
    command: 'mvn verify',
    timeoutMs: 22_000,
  })

  const allAudit = await verifyConfigModule.readWorkspaceVerifyConfigAudit(root)
  assert.equal(allAudit.status, 'valid')
  assert.equal(allAudit.entries.length, 3)
  assert.equal(allAudit.entries[0].after.repos['repo-a'].setup, 'pnpm install')
  assert.equal(allAudit.entries[1].before.repos['repo-a'].setup, 'pnpm install')
  assert.equal(allAudit.entries[1].after.repos['repo-a'].setup, 'mise install && pnpm install')
  assert.equal(allAudit.entries[2].after.repos['repo-a'].setup, 'mise install && pnpm install')
  assert.ok(await readFile(auditPath, 'utf8').then(text => text.includes('mise install && pnpm install')))

  // A slot may record only a setup convention; get-verify-config still reads it.
  const fourth = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-b', setup: 'uv sync' }],
    reason: '用户确认：repo-b 的 setup 约定',
  })
  assert.equal(fourth.isError, false, fourth.text)
  assert.equal(fourth.result.value.verifyConfig.repos['repo-b'].setup, 'uv sync')
  assert.equal(fourth.result.value.verifyConfig.repos['repo-b'].command, 'mvn verify')
})

test('set-verify-config writes the optional affected selection, get-verify-config reads it back, and partial updates keep it', async () => {
  const fixture = await twoSlotWorkspace('verify-config-affected')
  const { lead, root, configPath } = fixture

  const affected = {
    command: 'pnpm exec vitest run {tests}',
    timeoutMs: 600_000,
    map: {
      'src/task-verification.ts': ['test/task-verification.test.ts'],
      'src/**/*.ts': ['test/task-verification.test.ts', 'test/workspace-verify-config.test.ts'],
    },
  }

  const written = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    timing: 'closeout',
    repos: [
      { slot: 'repo-a', command: 'pnpm check', timeoutMs: 1_800_000, affected },
      { slot: 'repo-b', command: 'mvn verify', timeoutMs: 22_000 },
    ],
    reason: '用户确认：repo-a 的 affected 选测配置',
  })
  assert.equal(written.isError, false, written.text)
  assert.deepEqual(written.result.value.verifyConfig.repos['repo-a'].affected, affected,
    'set-verify-config accepts the optional affected selection and returns it')
  assert.equal('affected' in written.result.value.verifyConfig.repos['repo-b'], false,
    'a slot without an affected selection keeps the old shape')
  assert.match(written.result.value.verifyConfigAudit[0], /"affected":/)
  assert.match(written.text, /"affected":/)

  const read = await callTool(ctx, lead, WORKSPACE_TOOL, { action: 'get-verify-config' })
  assert.equal(read.isError, false, read.text)
  assert.equal(read.result.value.verifyConfigStatus, 'valid')
  assert.deepEqual(read.result.value.verifyConfig.repos['repo-a'].affected, affected,
    'get-verify-config returns the affected selection')
  assert.match(read.text, /pnpm exec vitest run/)

  const expected = {
    timing: 'closeout',
    repos: {
      'repo-a': { command: 'pnpm check', timeoutMs: 1_800_000, affected },
      'repo-b': { command: 'mvn verify', timeoutMs: 22_000 },
    },
  }
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), expected)
  const parsed = await verifyConfigModule.readWorkspaceVerifyConfig(root)
  assert.equal(parsed.status, 'valid')
  assert.deepEqual(parsed.config, expected)

  // Partial updates of command / timeoutMs / setup keep the existing affected selection.
  const commandOnly = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-a', command: 'pnpm check --new' }],
    reason: '用户确认：只改 repo-a 的验证命令',
  })
  assert.equal(commandOnly.isError, false, commandOnly.text)
  assert.equal(commandOnly.result.value.verifyConfig.repos['repo-a'].command, 'pnpm check --new')
  assert.deepEqual(commandOnly.result.value.verifyConfig.repos['repo-a'].affected, affected,
    'a command-only partial update keeps affected')

  const timeoutOnly = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-a', timeoutMs: 900_000 }],
    reason: '用户确认：只改 repo-a 的全量 timeoutMs',
  })
  assert.equal(timeoutOnly.isError, false, timeoutOnly.text)
  assert.equal(timeoutOnly.result.value.verifyConfig.repos['repo-a'].timeoutMs, 900_000)
  assert.deepEqual(timeoutOnly.result.value.verifyConfig.repos['repo-a'].affected, affected,
    'a timeoutMs-only partial update keeps affected')

  const setupOnly = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-a', setup: 'pnpm install' }],
    reason: '用户确认：只改 repo-a 的 setup',
  })
  assert.equal(setupOnly.isError, false, setupOnly.text)
  assert.equal(setupOnly.result.value.verifyConfig.repos['repo-a'].setup, 'pnpm install')
  assert.deepEqual(setupOnly.result.value.verifyConfig.repos['repo-a'].affected, affected,
    'a setup-only partial update keeps affected')

  const afterPartials = await callTool(ctx, lead, WORKSPACE_TOOL, { action: 'get-verify-config' })
  assert.equal(afterPartials.isError, false, afterPartials.text)
  assert.deepEqual(afterPartials.result.value.verifyConfig.repos['repo-a'].affected, affected)
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')).repos['repo-a'].affected, affected)

  // An explicit affected row replaces the stored selection (and an omitted
  // affected.timeoutMs falls back to the slot's timeoutMs).
  const replaced = {
    command: 'pnpm exec vitest run --project unit {tests}',
    timeoutMs: 120_000,
    map: { 'src/tools.ts': ['test/workspace-verify-config.test.ts'] },
  }
  const updated = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-a', affected: replaced }],
    reason: '用户确认：更新 repo-a 的 affected 选测配置',
  })
  assert.equal(updated.isError, false, updated.text)
  assert.deepEqual(updated.result.value.verifyConfig.repos['repo-a'].affected, replaced)
  assert.equal(updated.result.value.verifyConfig.repos['repo-a'].command, 'pnpm check --new')
  assert.equal(updated.result.value.verifyConfig.repos['repo-a'].timeoutMs, 900_000)
  assert.equal(updated.result.value.verifyConfig.repos['repo-a'].setup, 'pnpm install')

  const defaulted = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-a', affected: { command: 'pnpm test {tests}', map: { 'src/x.ts': ['test/x.test.ts'] } } }],
    reason: '用户确认：affected 省略 timeoutMs',
  })
  assert.equal(defaulted.isError, false, defaulted.text)
  assert.deepEqual(defaulted.result.value.verifyConfig.repos['repo-a'].affected, {
    command: 'pnpm test {tests}',
    timeoutMs: 900_000,
    map: { 'src/x.ts': ['test/x.test.ts'] },
  }, 'an omitted affected.timeoutMs defaults to the slot timeoutMs')
})

test('a setup-only Host write leaves the profile verify config effective and visibility reports the profile or unconfigured', async () => {
  const fixture = await twoSlotWorkspace('verify-config-setup-only-profile')
  const { lead, root } = fixture

  const written = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-a', setup: 'mise install' }],
    reason: '用户确认：先只记下 repo-a 的 setup',
  })
  assert.equal(written.isError, false, written.text)
  assert.equal(written.result.value.verifyConfig.repos['repo-a'].setup, 'mise install')
  assert.equal(written.result.value.verifyConfig.repos['repo-a'].command, undefined)

  const profile = {
    timing: 'closeout',
    repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 1234 } },
  }
  const resolved = await verifyConfigModule.resolveWorkspaceVerifyConfig({ workspace: root, profile })
  assert.equal(resolved.source, 'profile', 'the setup-only write does not suppress the profile fallback')
  assert.deepEqual(resolved.config, profile,
    'both the profile command and its closeout timing stay effective')

  const visibility = await verifyConfigModule.readWorkspaceVerifyVisibility({ workspace: root, profile })
  assert.deepEqual(visibility, {
    status: 'configured',
    source: 'profile',
    path: join(root, '.scratch', 'verify-config.json'),
    unconfigured: false,
  })
  const withoutProfile = await verifyConfigModule.readWorkspaceVerifyVisibility({ workspace: root })
  assert.equal(withoutProfile.status, 'unconfigured',
    'with no executable command anywhere, a setup-only file is unconfigured, not configured')
  assert.equal(withoutProfile.unconfigured, true)

  const withCommand = await callTool(ctx, lead, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-b', command: 'pnpm test', timeoutMs: 4321 }],
    reason: '用户确认：给 repo-b 写验证命令',
  })
  assert.equal(withCommand.isError, false, withCommand.text)
  const afterCommand = await verifyConfigModule.resolveWorkspaceVerifyConfig({ workspace: root, profile })
  assert.equal(afterCommand.source, 'workspace', 'a command-bearing Workspace file is authoritative')
  if (afterCommand.source !== 'workspace') throw new Error('expected the Workspace file to win')
  assert.equal(afterCommand.config.timing, 'each')
  assert.deepEqual(afterCommand.config.repos['repo-b'], { command: 'pnpm test', timeoutMs: 4321 })
  assert.equal(afterCommand.config.repos['repo-a'], undefined,
    'the command-bearing file is not merged with the profile slots')
})


test('init confirmation over a partially covering profile materializes the profile command and timing', async () => {
  const fixture = await twoSlotWorkspace('verify-config-init-partial-profile')
  const { root, lead, configPath } = fixture

  const selected = await callPanel(ctx, lead, { action: 'init-select', path: root, range: 1 })
  assert.equal(selected.ok, true, selected.text)
  assert.equal(selected.value.range, 1)
  await waitIdle(lead)

  const questions = []
  const off = ctx.on('user-questions/request', async (request) => {
    questions.push(...request.questions)
    return {
      answers: request.questions.map(question => {
        if (question.id === 'workspace-init-verify:repo-b') {
          return { id: question.id, selected: [], custom: 'pnpm --filter repo-b check' }
        }
        if (question.id.startsWith('workspace-init-verify:')) return { id: question.id, selected: [] }
        if (question.id.startsWith('workspace-init-setup:')) return { id: question.id, selected: [] }
        if (question.id === 'repo.start') return { id: question.id, selected: [], custom: '' }
        return { id: question.id, selected: [], custom: `answer-${question.id}` }
      }),
    }
  })
  let executed
  try {
    executed = await callTool(ctx, lead, INIT_TOOL, { action: 'execute' })
  } finally {
    off()
  }
  assert.equal(executed.isError, false, executed.text)

  assert.deepEqual(
    questions.filter(question => question.id.startsWith('workspace-init-verify:'))
      .map(question => question.id),
    ['workspace-init-verify:repo-b'],
    'the profile-covered repo-a is not asked; only the remaining slot gets a verification card',
  )
  const discovery = executed.result.value.verifyDiscovery
  assert.equal(discovery.status, 'written')
  assert.deepEqual(discovery.written, ['repo-b'])

  const config = JSON.parse(await readFile(configPath, 'utf8'))
  assert.equal(config.timing, 'closeout', 'the profile timing is materialized with the confirmation')
  assert.deepEqual(config.repos['repo-a'], PARTIAL_PROFILE.repos['repo-a'],
    'the profile-covered command and timeoutMs are materialized into the Workspace file')
  assert.equal(config.repos['repo-b'].command, 'pnpm --filter repo-b check')

  const resolved = await verifyConfigModule.resolveWorkspaceVerifyConfig({
    workspace: root,
    profile: PARTIAL_PROFILE,
  })
  assert.equal(resolved.source, 'workspace')
  if (resolved.source !== 'workspace') throw new Error('expected the written Workspace file to win')
  assert.equal(resolved.config.timing, 'closeout')
  assert.deepEqual(resolved.config.repos['repo-a'], PARTIAL_PROFILE.repos['repo-a'])
  assert.equal(resolved.config.repos['repo-b'].command, 'pnpm --filter repo-b check')
})
