import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callTool,
  createWorkbenchWorkspace,
  runGit,
} from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const GIT_TOOL = 'superagent_git'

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

/**
 * Build a bound Workspace with one writable 'dev' repository on its own
 * feature branch, a bare origin remote, and a recorded remote HEAD branch
 * (`trunkline`) that is neither main nor master.
 */
async function createGuardWorkspace(label) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const workspace = join(base, 'workspace')
  const main = join(base, 'repo-a-main')
  const branch = 'feature/demo'
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos: [{ slot: 'repo-a', main, branch }],
  })
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  const root = await realpath(workspace)
  const repoPath = join(root, 'repo-a')
  const origin = join(base, 'origin.git')
  runGit(['init', '-q', '--bare', origin], base)
  runGit(['remote', 'add', 'origin', origin], repoPath)
  runGit(['push', '-q', 'origin', branch], repoPath)
  // The recorded remote HEAD is a deployment-specific trunk branch name.
  runGit(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunkline'], repoPath)
  return { base, root, repoPath, origin, branch, agent }
}

/** Add one committed intermediate branch in its own worktree outside the Workspace. */
async function createIntermediate(workspace, name = 'feature/intermediate', file = 'feature.txt') {
  const path = join(workspace.base, name.replaceAll('/', '-'))
  runGit(['worktree', 'add', '-q', '-b', name, path, workspace.branch], workspace.repoPath)
  await writeFile(join(path, file), 'intermediate work\n', 'utf8')
  runGit(['add', '.'], path)
  runGit(['commit', '-q', '-m', 'intermediate work'], path)
  return path
}

test('status reports reserved main/master plus the recorded remote HEAD as trunk', async () => {
  const ws = await createGuardWorkspace('guard-status')
  const status = await callTool(ctx, ws.agent, GIT_TOOL, { action: 'status' })
  assert.equal(status.isError, false, status.text)
  const value = status.result.value
  assert.equal(value.action, 'status')
  assert.equal(value.workspace, ws.root)
  assert.equal(value.repositories.length, 1)
  const repo = value.repositories[0]
  assert.equal(repo.repo, 'repo-a')
  assert.equal(repo.branch, 'feature/demo')
  assert.equal(repo.current, 'feature/demo')
  assert.deepEqual(repo.reserved, ['main', 'master'])
  assert.deepEqual(repo.remoteHead, ['trunkline'])
  assert.deepEqual(repo.trunk, ['main', 'master', 'trunkline'])
  assert.equal(repo.assigned.includes('feature/demo'), true)
  assert.match(status.text, /trunk=main, master, trunkline/)
})

test('merging an intermediate branch into the own feature branch is allowed', async () => {
  const ws = await createGuardWorkspace('guard-merge')
  await createIntermediate(ws)
  const before = runGit(['rev-parse', 'HEAD'], ws.repoPath).trim()
  const merged = await callTool(ctx, ws.agent, GIT_TOOL, {
    action: 'merge',
    branch: 'feature/intermediate',
  })
  assert.equal(merged.isError, false, merged.text)
  const value = merged.result.value
  assert.equal(value.action, 'merge')
  assert.equal(value.repository, 'repo-a')
  assert.equal(value.branch, 'feature/intermediate')
  assert.equal(value.target, 'feature/demo')
  assert.equal(value.status, 'merged')
  assert.equal(value.previousHead, before)
  assert.notEqual(value.head, before)
  assert.equal(value.mergeCommit, value.head)
  assert.equal(await readFile(join(ws.repoPath, 'feature.txt'), 'utf8'), 'intermediate work\n')
  assert.equal(runGit(['rev-parse', 'HEAD'], ws.repoPath).trim(), value.head)
})

test('merge into main, master, or the recorded remote HEAD is refused without moving HEAD', async () => {
  const ws = await createGuardWorkspace('guard-merge-refused')
  await createIntermediate(ws)
  const headBefore = runGit(['rev-parse', 'HEAD'], ws.repoPath).trim()
  for (const target of ['main', 'master', 'trunkline']) {
    const refused = await callTool(ctx, ws.agent, GIT_TOOL, {
      action: 'merge',
      branch: 'feature/intermediate',
      target,
    })
    assert.equal(refused.isError, true, `merge into ${target} must be refused`)
    assert.match(refused.text, /trunk-advance-forbidden/)
    assert.match(refused.text, new RegExp(`refusing to merge "${target}"`))
    assert.match(refused.text, /human/)
    assert.equal(runGit(['rev-parse', 'HEAD'], ws.repoPath).trim(), headBefore,
      `merge into ${target} must not move HEAD`)
    let targetHead
    try {
      targetHead = runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${target}`], ws.repoPath).trim()
    } catch {
      targetHead = undefined
    }
    if (targetHead !== undefined) {
      assert.equal(targetHead, headBefore, `merge into ${target} must not create a merge commit`)
    }
  }
  // The trunk boundary is not a generic "merge is broken": a non-trunk target
  // that is not the own feature branch is refused for its own distinct reason.
  const otherTarget = await callTool(ctx, ws.agent, GIT_TOOL, {
    action: 'merge',
    branch: 'feature/intermediate',
    target: 'feature/not-ours',
  })
  assert.equal(otherTarget.isError, true)
  assert.match(otherTarget.text, /target-not-feat-branch/)
})

test('push allows an assigned branch and rejects trunk and unassigned branches', async () => {
  const ws = await createGuardWorkspace('guard-push')
  await createIntermediate(ws)
  const merged = await callTool(ctx, ws.agent, GIT_TOOL, {
    action: 'merge',
    branch: 'feature/intermediate',
  })
  assert.equal(merged.isError, false, merged.text)

  const pushed = await callTool(ctx, ws.agent, GIT_TOOL, { action: 'push' })
  assert.equal(pushed.isError, false, pushed.text)
  assert.equal(pushed.result.value.branch, 'feature/demo')
  assert.equal(pushed.result.value.remote, 'origin')
  const remoteRef = runGit(
    ['ls-remote', 'origin', 'refs/heads/feature/demo'],
    ws.repoPath,
  ).trim()
  assert.ok(remoteRef.startsWith(pushed.result.value.head), remoteRef)

  for (const branch of ['main', 'master', 'trunkline']) {
    const refused = await callTool(ctx, ws.agent, GIT_TOOL, { action: 'push', branch })
    assert.equal(refused.isError, true, `push of ${branch} must be refused`)
    assert.match(refused.text, /trunk-advance-forbidden/)
  }

  runGit(['branch', 'feature/unassigned', 'feature/demo'], ws.repoPath)
  const unassigned = await callTool(ctx, ws.agent, GIT_TOOL, {
    action: 'push',
    branch: 'feature/unassigned',
  })
  assert.equal(unassigned.isError, true)
  assert.match(unassigned.text, /branch-not-assigned/)
})

test('create_pr accepts main as target while opening a pull request never advances trunk', async () => {
  const ws = await createGuardWorkspace('guard-pr')
  runGit(['remote', 'add', 'upstream', 'https://github.com/example/repo.git'], ws.repoPath)
  const before = runGit(['rev-parse', 'HEAD'], ws.repoPath).trim()
  const originalFetch = globalThis.fetch
  const originalToken = process.env.GITHUB_TOKEN
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init })
    return {
      status: 201,
      text: async () => JSON.stringify({
        number: 12,
        html_url: 'https://github.com/example/repo/pull/12',
      }),
    }
  }
  process.env.GITHUB_TOKEN = 'trunk-guard-host-test-token'
  try {
    const created = await callTool(ctx, ws.agent, GIT_TOOL, {
      action: 'create_pr',
      branch: 'feature/demo',
      target: 'main',
      remote: 'upstream',
      title: 'Promote feature',
      body: 'Ready for review',
    })
    assert.equal(created.isError, false, created.text)
    const value = created.result.value
    assert.equal(value.action, 'create_pr')
    assert.equal(value.target, 'main')
    assert.equal(value.branch, 'feature/demo')
    assert.equal(value.platform, 'github')
    assert.equal(value.number, '12')
    assert.equal(value.url, 'https://github.com/example/repo/pull/12')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://api.github.com/repos/example/repo/pulls')
    const payload = JSON.parse(requests[0].init.body)
    assert.equal(payload.base, 'main')
    assert.equal(payload.head, 'feature/demo')
    assert.equal(payload.title, 'Promote feature')
    assert.equal(requests[0].init.headers.Authorization, 'Bearer trunk-guard-host-test-token')
    assert.equal(runGit(['rev-parse', 'HEAD'], ws.repoPath).trim(), before,
      'opening a pull request must not move the local trunk or branch')
    assert.equal(runGit(['rev-parse', 'main'], ws.repoPath).trim(), before,
      'opening a pull request must not advance main')
  } finally {
    globalThis.fetch = originalFetch
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = originalToken
  }

  // An unassigned branch cannot open a pull request either.
  runGit(['branch', 'feature/unassigned', 'feature/demo'], ws.repoPath)
  const unassigned = await callTool(ctx, ws.agent, GIT_TOOL, {
    action: 'create_pr',
    branch: 'feature/unassigned',
    target: 'main',
    remote: 'upstream',
  })
  assert.equal(unassigned.isError, true)
  assert.match(unassigned.text, /branch-not-assigned/)
})
