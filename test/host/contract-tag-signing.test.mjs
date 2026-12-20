import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callTool,
  createWorkbenchWorkspace,
  runGit,
  workspaceIndexV2,
} from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const CONTRACT_TAG_TOOL = 'superagent_contract_tag'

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

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

function head(repo, ref) {
  return runGit(['rev-parse', ref], repo).trim()
}

/**
 * Build a bound Workspace with one `contract` repository on its own feature
 * branch, a bare origin remote, and a recorded remote HEAD branch (`main` by
 * default; pass `trunk` for a deployment-specific trunk name).
 */
async function createContractWorkspace(label, options = {}) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const workspace = join(base, 'workspace')
  const branch = options.branch ?? 'feature/contract'
  const trunk = options.trunk ?? 'main'
  const main = join(base, 'contract-main')
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos: [{ slot: 'contract-a', main, branch }],
  })
  const root = await realpath(workspace)
  const repoPath = join(root, 'contract-a')
  const origin = join(base, 'origin.git')

  // The contract branch carries a real change the human PR merges; without it
  // the branch tip would equal main and look already merged.
  await writeFile(join(repoPath, 'contract.md'), '# Contract v1\n', 'utf8')
  runGit(['add', '.'], repoPath)
  runGit(['commit', '-q', '-m', 'contract v1 wording'], repoPath)

  runGit(['init', '-q', '--bare', origin], base)
  runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], origin)
  runGit(['remote', 'add', 'origin', origin], repoPath)
  runGit(['push', '-q', 'origin', branch], repoPath)
  runGit(['push', '-q', 'origin', 'main'], repoPath)
  if (trunk !== 'main') {
    runGit(['branch', trunk, 'main'], repoPath)
    runGit(['push', '-q', 'origin', trunk], repoPath)
  }
  runGit(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${trunk}`], repoPath)

  await writeFile(join(root, 'WORKSPACE.md'), workspaceIndexV2(`${label} workbench`, [{
    slot: 'contract-a',
    type: 'contract',
    repository: '.git/contract-a',
    branch,
  }]), 'utf8')

  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: root })
  assert.equal(entered.isError, false, entered.text)
  return { base, root, repoPath, main, origin, branch, trunk, agent }
}

/**
 * A human reviews and merges the contract PR on the remote: clone the bare
 * origin, merge the contract branch into the trunk branch there with a real
 * merge commit, and push the trunk. The Workspace's local refs stay stale, so
 * the plugin has to refresh the trunk before it can verify the merge.
 */
async function humanMergeOnRemote(ws) {
  const clone = join(ws.base, `human-clone-${Math.random().toString(36).slice(2)}`)
  runGit(['clone', '-q', ws.origin, clone], ws.base)
  runGit(['checkout', '-q', ws.trunk], clone)
  runGit(['merge', '--no-ff', '-q', '-m', 'human merges the contract PR', `origin/${ws.branch}`], clone)
  const merged = head(clone, 'HEAD')
  runGit(['push', '-q', 'origin', ws.trunk], clone)
  return merged
}

test('after the human merge, tag verifies the trunk result, creates the tag there and records it', async () => {
  const ws = await createContractWorkspace('sign-after-merge')
  const trunkBefore = head(ws.repoPath, `refs/heads/${ws.trunk}`)
  const branchBefore = head(ws.repoPath, `refs/heads/${ws.branch}`)
  const indexBefore = await readFile(join(ws.root, 'WORKSPACE.md'), 'utf8')

  // Before any human merge the validation fails and no tag exists.
  const refused = await callTool(ctx, ws.agent, CONTRACT_TAG_TOOL, {
    action: 'tag',
    repo: 'contract-a',
    tag: 'v1.0.0',
  })
  assert.equal(refused.isError, true, refused.text)
  assert.match(refused.text, /merge-not-verified/u)
  assert.match(refused.text, /contract-a/u)
  assert.match(refused.text, /no tag was created/iu)
  assert.equal(await pathExists(join(ws.repoPath, 'refs', 'tags', 'v1.0.0')), false)
  assert.equal(await readFile(join(ws.root, 'WORKSPACE.md'), 'utf8'), indexBefore)

  const merged = await humanMergeOnRemote(ws)
  assert.notEqual(merged, trunkBefore)

  // Without refreshing, the stale local refs cannot see the remote merge.
  const stale = await callTool(ctx, ws.agent, CONTRACT_TAG_TOOL, {
    action: 'tag',
    repo: 'contract-a',
    tag: 'v1.0.0',
    refresh: false,
  })
  assert.equal(stale.isError, true, stale.text)
  assert.match(stale.text, /merge-not-verified/u)
  assert.equal(runGit(['tag', '--list'], ws.repoPath).trim(), '', 'the stale refusal created no tag')

  const tagged = await callTool(ctx, ws.agent, CONTRACT_TAG_TOOL, {
    action: 'tag',
    repo: 'contract-a',
    tag: 'v1.0.0',
  })
  assert.equal(tagged.isError, false, tagged.text)
  const value = tagged.result.value
  assert.equal(value.action, 'tag')
  assert.equal(value.repo, 'contract-a')
  assert.equal(value.tag, 'v1.0.0')
  assert.equal(value.commit, merged)
  assert.equal(value.trunk, 'main')
  assert.equal(value.branch, ws.branch)
  assert.equal(value.created, true)
  assert.equal(value.changed, true)

  // The tag is an annotated tag whose peeled commit is the verified trunk merge.
  assert.equal(head(ws.repoPath, 'refs/tags/v1.0.0^{}'), merged)
  assert.equal(runGit(['cat-file', '-t', 'refs/tags/v1.0.0'], ws.repoPath).trim(), 'tag')
  assert.equal(head(ws.repoPath, 'refs/remotes/origin/main'), merged)

  // Tagging changes no trunk commit content and moves no branch: the local
  // main branch stays exactly where the human left it (the plugin only
  // refreshed the remote-tracking ref) and the worktree branch is untouched.
  assert.equal(head(ws.repoPath, 'refs/heads/main'), trunkBefore)
  assert.equal(head(ws.repoPath, 'refs/heads/feature/contract'), branchBefore)
  assert.equal(runGit(['branch', '--show-current'], ws.repoPath).trim(), ws.branch)
  assert.equal(runGit(['status', '--porcelain'], ws.repoPath).trim(), '')

  const indexAfter = await readFile(join(ws.root, 'WORKSPACE.md'), 'utf8')
  assert.match(indexAfter, /\| `contract-a` \| contract \|[^\n]*\| `v1\.0\.0` \| `contract-a` \|/u)

  // Retrying is idempotent: the tag already sits on the verified trunk commit.
  const again = await callTool(ctx, ws.agent, CONTRACT_TAG_TOOL, {
    action: 'tag',
    repo: 'contract-a',
    tag: 'v1.0.0',
  })
  assert.equal(again.isError, false, again.text)
  assert.equal(again.result.value.created, false)
  assert.equal(again.result.value.changed, false)
  assert.equal(again.result.value.commit, merged)

  const listed = await callTool(ctx, ws.agent, CONTRACT_TAG_TOOL, { action: 'list' })
  assert.equal(listed.isError, false, listed.text)
  const view = listed.result.value.repositories.find(repository => repository.repo === 'contract-a')
  assert.equal(view.contract, 'v1.0.0')
  assert.equal(view.tagExists, true)
  assert.ok(view.tags.includes('v1.0.0'))
})

test('a merged contract repository uses the recorded remote HEAD branch as its trunk', async () => {
  const ws = await createContractWorkspace('sign-trunkline', { trunk: 'trunkline' })
  const mainBefore = head(ws.repoPath, 'refs/heads/main')
  const trunklineBefore = head(ws.repoPath, 'refs/heads/trunkline')

  const merged = await humanMergeOnRemote(ws)
  const tagged = await callTool(ctx, ws.agent, CONTRACT_TAG_TOOL, {
    action: 'tag',
    repo: 'contract-a',
    tag: 'contract-v2',
    remote: 'origin',
  })
  assert.equal(tagged.isError, false, tagged.text)
  assert.equal(tagged.result.value.trunk, 'trunkline')
  assert.equal(tagged.result.value.commit, merged)
  assert.equal(head(ws.repoPath, 'refs/tags/contract-v2^{}'), merged)
  assert.equal(head(ws.repoPath, 'refs/heads/main'), mainBefore, 'main was not the merged trunk and did not move')
  assert.equal(head(ws.repoPath, 'refs/heads/trunkline'), trunklineBefore, 'the plugin did not advance trunkline itself')
})

test('a non-trunk merge, an invalid tag name and a trunk branch as the contract branch are refused', async () => {
  const ws = await createContractWorkspace('sign-refused')

  // A merge into a branch that is not part of the 06 trunk boundary is not a
  // verified contract merge.
  runGit(['branch', 'release/x', 'main'], ws.repoPath)
  runGit(['checkout', '-q', 'release/x'], ws.repoPath)
  runGit(['merge', '--no-ff', '-q', '-m', 'merge into a non-trunk branch', ws.branch], ws.repoPath)
  runGit(['checkout', '-q', ws.branch], ws.repoPath)
  const nonTrunk = await callTool(ctx, ws.agent, CONTRACT_TAG_TOOL, {
    action: 'tag',
    repo: 'contract-a',
    tag: 'v1.0.0',
  })
  assert.equal(nonTrunk.isError, true, nonTrunk.text)
  assert.match(nonTrunk.text, /merge-not-verified/u)
  assert.match(nonTrunk.text, /no tag was created/iu)
  assert.equal(runGit(['tag', '--list'], ws.repoPath).trim(), '')

  const unknownRemote = await callTool(ctx, ws.agent, CONTRACT_TAG_TOOL, {
    action: 'tag',
    repo: 'contract-a',
    tag: 'v1.0.0',
    remote: 'nowhere',
  })
  assert.equal(unknownRemote.isError, true, unknownRemote.text)
  assert.match(unknownRemote.text, /remote-not-found/u)
  assert.equal(runGit(['tag', '--list'], ws.repoPath).trim(), '')

  // A valid merge is still refused when the tag name is not a valid Git tag:
  // the validation comes before any tag is created.
  await humanMergeOnRemote(ws)
  const invalid = await callTool(ctx, ws.agent, CONTRACT_TAG_TOOL, {
    action: 'tag',
    repo: 'contract-a',
    tag: 'not a tag',
  })
  assert.equal(invalid.isError, true, invalid.text)
  assert.match(invalid.text, /tag-invalid/u)
  assert.equal(runGit(['tag', '--list'], ws.repoPath).trim(), '')

  // A repository whose recorded branch is itself trunk can never be a contract
  // PR merge; refuse instead of tagging the trunk without a merge.
  const trunkWs = await createContractWorkspace('sign-trunk-branch')
  await writeFile(join(trunkWs.root, 'WORKSPACE.md'), workspaceIndexV2('sign-trunk-branch workbench', [{
    slot: 'contract-a',
    type: 'contract',
    repository: '.git/contract-a',
    branch: 'main',
  }]), 'utf8')
  const trunkBranch = await callTool(ctx, trunkWs.agent, CONTRACT_TAG_TOOL, {
    action: 'tag',
    repo: 'contract-a',
    tag: 'v1.0.0',
  })
  assert.equal(trunkBranch.isError, true, trunkBranch.text)
  assert.match(trunkBranch.text, /branch-is-trunk/u)
  assert.equal(runGit(['tag', '--list'], trunkWs.repoPath).trim(), '')
})

test('an existing tag that points at another commit is never moved or replaced', async () => {
  const ws = await createContractWorkspace('sign-existing-tag')
  const initial = head(ws.repoPath, 'refs/heads/main')
  runGit(['tag', 'v1.0.0', initial], ws.repoPath)
  const indexBefore = await readFile(join(ws.root, 'WORKSPACE.md'), 'utf8')

  const merged = await humanMergeOnRemote(ws)
  assert.notEqual(merged, initial)
  const refused = await callTool(ctx, ws.agent, CONTRACT_TAG_TOOL, {
    action: 'tag',
    repo: 'contract-a',
    tag: 'v1.0.0',
  })
  assert.equal(refused.isError, true, refused.text)
  assert.match(refused.text, /tag-already-exists/u)
  assert.match(refused.text, /Refusing to overwrite or move/u)
  assert.equal(head(ws.repoPath, 'refs/tags/v1.0.0^{}'), initial,
    'the existing tag still points at its original commit')
  assert.equal(await readFile(join(ws.root, 'WORKSPACE.md'), 'utf8'), indexBefore,
    'a refused tag leaves the repository table unchanged')
})
