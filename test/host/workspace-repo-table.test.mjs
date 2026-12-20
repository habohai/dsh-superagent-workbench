import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callTool,
  createWorkbenchWorkspace,
  workspaceIndexV2,
} from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'
const PACKET_TOOL = 'superagent_task_packet'

let host
let ctx
let pluginModule
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
})

after(async () => {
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

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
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

/** Create a bound Workspace whose WORKSPACE.md carries the marked v2 table. */
async function createV2Workspace(label) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const definitions = [
    { slot: 'api', type: 'dev', branch: `feature/${label}-dev` },
    { slot: 'contract', type: 'contract', branch: `feature/${label}-contract`, contract: 'v1.3.0' },
    { slot: 'upstream', type: 'reference', branch: `feature/${label}-reference` },
  ]
  const repos = definitions.map(definition => ({
    slot: definition.slot,
    main: join(base, `${definition.slot}-main`),
    branch: definition.branch,
  }))
  await createWorkbenchWorkspace(workspace, { title: `${label} workbench`, repos })
  const rows = definitions.map(definition => ({
    slot: definition.slot,
    type: definition.type,
    repository: `.git/${definition.slot}`,
    branch: definition.branch,
    ...(definition.contract === undefined ? {} : { contract: definition.contract }),
  }))
  await writeFile(join(workspace, 'WORKSPACE.md'), workspaceIndexV2(`${label} workbench`, rows), 'utf8')
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), agent, repos, rows }
}

async function writeTicket(workspace, feature, fileName) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, fileName),
    `# ${fileName.replace(/\.md$/u, '')}\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n`,
    'utf8',
  )
}

test('the real Host layout check reads the v2 table and identifies dev, contract, and reference types', async () => {
  const { workspace, agent } = await createV2Workspace('v2-types')
  const inspected = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'inspect', path: workspace })
  assert.equal(inspected.isError, false, inspected.text)
  const layout = inspected.result.value.layout
  assert.equal(layout.valid, true)
  assert.equal(layout.repositoryTableVersion, 2)
  assert.deepEqual(layout.warnings, [])
  assert.deepEqual(
    layout.repos.filter(repo => repo.listed).map(repo => ({
      slot: repo.slot,
      type: repo.type,
      ...(repo.contract === undefined ? {} : { contract: repo.contract }),
    })),
    [
      { slot: 'api', type: 'dev' },
      { slot: 'contract', type: 'contract', contract: 'v1.3.0' },
      { slot: 'upstream', type: 'reference' },
    ],
  )
})

test('a reference repository cannot be assigned to create_worktree or a write Task Packet', async () => {
  const { workspace, agent } = await createV2Workspace('v2-reference')
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')

  const created = await callTool(ctx, agent, TASK_TOOL, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['upstream'],
  })
  assert.equal(created.isError, true)
  assert.match(created.text, /reference/i)
  assert.match(created.text, /read-only/i)
  assert.match(created.text, /cannot be assigned to a write Task/i)
  assert.equal(await pathExists(taskRoot), false, 'no task worktree is allocated for a reference repository')

  const validated = await callTool(ctx, agent, PACKET_TOOL, {
    feature: 'demo',
    task: 'demo/10',
    goal: 'Build the header widget.',
    acceptance: ['The header renders the blue widget.'],
    nonGoals: ['Do not change unrelated components.'],
    readOnly: false,
    repos: [{
      repo: 'upstream',
      writablePaths: ['src/widget.ts'],
      writableModules: ['widget'],
      testEnvironment: 'pnpm test',
      testEvidence: 'pnpm test passes',
    }],
    facts: [],
    permissions: {
      tools: ['read', 'write', 'bash'],
      skills: [],
      readBoundary: ['Read the assigned task worktree and Workspace docs.'],
      writeBoundary: ['Write only the listed paths in the assigned task worktree.'],
      whenToReportOrAsk: ['Ask the Domain Lead before widening the scope.'],
    },
  })
  assert.equal(validated.isError, true)
  assert.match(validated.text, /reference/i)
  assert.match(validated.text, /read-only/i)
  assert.match(validated.text, /write Task/i)
  assert.equal(await pathExists(taskRoot), false)
})

test('an invalid repository type is a clear Host error instead of silently becoming dev', async () => {
  const { workspace, agent } = await createV2Workspace('v2-invalid')
  const path = join(workspace, 'WORKSPACE.md')
  const content = await readFile(path, 'utf8')
  await writeFile(path, content.replace('| `upstream` | reference |', '| `upstream` | mystery |'), 'utf8')
  const inspected = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'inspect', path: workspace })
  assert.equal(inspected.isError, true)
  assert.match(inspected.text, /invalid type "mystery"/)
  assert.match(inspected.text, /upstream/)
})

test('a marker missing or mismatching warns in the Host and the guarded writer stops without touching the file', async () => {
  const { workspace, agent } = await createV2Workspace('v2-marker')
  const path = join(workspace, 'WORKSPACE.md')
  const original = await readFile(path, 'utf8')
  const withoutMarker = original.replace('<!-- workbench-repo-table: v2 -->\n', '')
  assert.notEqual(withoutMarker, original)
  await writeFile(path, withoutMarker, 'utf8')

  const inspected = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'inspect', path: workspace })
  assert.equal(inspected.isError, false, inspected.text)
  assert.match(inspected.text, /Warning:/)
  assert.match(inspected.text, /version marker/)
  const layout = inspected.result.value.layout
  assert.equal(layout.valid, true)
  assert.equal(layout.warnings.length, 1)
  assert.equal(layout.repositoryTableVersion, 1)

  const tableModule = await import(pathToFileURL(join(host.workspace, 'lib', 'repository-table.js')).href)
  const rows = layout.repos.filter(repo => repo.listed).map(repo => ({
    slot: repo.slot,
    type: repo.type,
    repository: `.git/${repo.slot}`,
    branch: repo.branch ?? '',
    directory: repo.slot,
    ...(repo.contract === undefined ? {} : { contract: repo.contract }),
  }))
  await assert.rejects(
    () => tableModule.writeWorkspaceRepositoryTable(workspace, rows),
    (error) => error.code === 'repository-table-conflict' && /version marker/.test(error.message),
  )
  assert.equal(await readFile(path, 'utf8'), withoutMarker, 'the refused write left WORKSPACE.md unchanged')

  await writeFile(path, original.replace('<!-- workbench-repo-table: v2 -->', '<!-- workbench-repo-table: v3 -->'), 'utf8')
  const mismatched = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'inspect', path: workspace })
  assert.equal(mismatched.isError, false, mismatched.text)
  assert.match(mismatched.text, /"v3".*not v2/)
  assert.equal(mismatched.result.value.layout.warnings.length, 1)
})
