/**
 * Real-filesystem fixtures and product-seam callers shared by Workspace entry
 * Host tests.
 */

import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir, readlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

/** Slash command the panel Client calls through `remote.commands.execute`. */
export const PANEL_COMMAND = 'superagent-workspace'

/**
 * Run one Git command with a deterministic identity.
 * @param args - Git arguments.
 * @param cwd - working directory for the command.
 * @returns captured standard output.
 */
export function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Superagent Test',
      GIT_AUTHOR_EMAIL: 'superagent-test@example.invalid',
      GIT_COMMITTER_NAME: 'Superagent Test',
      GIT_COMMITTER_EMAIL: 'superagent-test@example.invalid',
    },
  })
}

/** Run one quiet Git command, discarding output. */
function git(args, cwd) {
  runGit(args, cwd)
}

/** Create one ordinary Git repository with a committed file. */
export async function createGitRepo(directory) {
  await mkdir(directory, { recursive: true })
  git(['init', '-q', '-b', 'main'], directory)
  await writeFile(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(['add', '.'], directory)
  git(['commit', '-q', '-m', 'initial'], directory)
  return directory
}

/** Add one linked worktree on a new branch. */
export function addWorktree(repository, path, branch) {
  git(['worktree', 'add', '-q', '-b', branch, path], repository)
}

/** Render a `WORKSPACE.md` carrying the repository table the plugin recognizes. */
export function workspaceIndex(title, rows = []) {
  const body = rows.length === 0
    ? '| — | — | — | — |'
    : rows.map(row => `| \`${row.slot}\` | \`${row.repository}\` | \`${row.branch}\` | \`${row.slot}\` |`).join('\n')
  return `# ${title}

## 仓库工作树

| Worktree | 真实仓库 | 分支 | 目录 |
| --- | --- | --- | --- |
${body}

## 文档

- （尚未写入文档）

## 目录约定

- 文档位于 \`docs/\`。
`
}

/** Render a `WORKSPACE.md` carrying the v2 marked repository table. */
export function workspaceIndexV2(title, rows = []) {
  const body = rows.length === 0
    ? '| — | — | — | — | — | — |'
    : rows.map((row) => {
      const type = row.type ?? 'dev'
      const contract = row.contract === undefined ? '-' : `\`${row.contract}\``
      return `| \`${row.slot}\` | ${type} | \`${row.repository}\` | \`${row.branch}\` | ${contract} | \`${row.slot}\` |`
    }).join('\n')
  return `# ${title}

## 仓库工作树

<!-- workbench-repo-table: v2 -->
| Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |
| --- | --- | --- | --- | --- | --- |
${body}

## 文档

- （尚未写入文档）

## 目录约定

- 文档位于 \`docs/\`。
`
}

/**
 * Materialize a minimal existing Workbench layout.
 * @param root - workspace directory to create.
 * @param options - title, omitted layout items, repository rows to create, and
 *   `v2: true` to write the current v2-marked repository table (the default is
 *   the legacy four-column table that old Workbench directories carry).
 * @returns canonical-ish root and the created workspace metadata.
 */
export async function createWorkbenchWorkspace(root, options = {}) {
  const title = options.title ?? basename(root)
  const omit = new Set(options.omit ?? [])
  await mkdir(root, { recursive: true })
  if (!omit.has('docs')) await mkdir(join(root, 'docs'), { recursive: true })
  if (!omit.has('AGENTS.md')) await writeFile(join(root, 'AGENTS.md'), `# ${title}\n\nFixture entry file.\n`, 'utf8')
  if (!omit.has('GLOSSARY.md')) await writeFile(join(root, 'GLOSSARY.md'), '# Glossary\n\nFixture glossary.\n', 'utf8')
  const rows = []
  for (const repo of options.repos ?? []) {
    const main = await createGitRepo(repo.main)
    addWorktree(main, join(root, repo.slot), repo.branch)
    rows.push({ slot: repo.slot, repository: basename(main), branch: repo.branch })
  }
  if (!omit.has('WORKSPACE.md')) {
    const index = options.v2 === true ? workspaceIndexV2(title, rows) : workspaceIndex(title, rows)
    await writeFile(join(root, 'WORKSPACE.md'), index, 'utf8')
  }
  return { root, title, rows }
}

/** Snapshot every directory entry and file body under one root. */
export async function snapshotDirectory(root, prefix = '') {
  const snapshot = {}
  const entries = await readdir(join(root, prefix), { withFileTypes: true })
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const full = join(root, relative)
    if (entry.isDirectory()) {
      snapshot[`${relative}/`] = 'directory'
      Object.assign(snapshot, await snapshotDirectory(root, relative))
    } else if (entry.isSymbolicLink()) {
      snapshot[relative] = `symlink:${await readlink(full)}`
    } else {
      snapshot[relative] = await readFile(full, 'utf8')
    }
  }
  return snapshot
}

/** Execute one model-facing tool call as a real Agent. */
export async function callTool(ctx, agent, name, args) {
  if (agent !== undefined && agent.session?.header?.origin !== 'subagent') {
    const grant = await import('./test-orchestrator-grant.mjs')
    if (name === 'superagent_worker') {
      // The conformance fixtures still build review-ready tickets by calling
      // superagent_worker from their bound Domain Lead. Run authorization
      // now belongs to the controller, so the helper gives that Session the
      // test-orchestrator role (a production Domain Lead is refused).
      await grant.enableTestOrchestratorRole(agent)
      grant.setTestWorkerPlan(agent, args)
    }
    if (name === 'superagent_run' && args?.action === 'start' && await grant.isBoundPlanningAgent(agent)) {
      // The run-loop conformance fixtures used the legacy direct main path;
      // drive the same Host loop through a provisioned orchestrator identity
      // and resume its suspensions in-process.
      return await grant.invokeTestRunStart(ctx, agent, args)
    }
  }
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: `call-${Math.random().toString(36).slice(2)}`,
      name,
      arguments: JSON.stringify(args),
    }],
    signal: new AbortController().signal,
    ...(agent === undefined ? {} : { agent }),
  })
  const result = batch.results[0].result
  return {
    result,
    text: result.content.map(block => block.text ?? '').join(''),
    isError: result.isError,
  }
}

/** Execute the panel's session command against the real Host command registry. */
export async function callPanel(ctx, agent, payload) {
  const line = `/${PANEL_COMMAND} ${JSON.stringify(payload)}`
  const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal)
  if (execution === undefined) {
    return { ok: false, text: 'command not registered', value: undefined, execution }
  }
  const result = execution.result
  if (result.kind === 'error') {
    return { ok: false, text: result.text, value: undefined, execution }
  }
  let value
  try {
    value = JSON.parse(result.text ?? '')
  } catch {
    value = undefined
  }
  return { ok: true, text: result.text ?? '', value, execution }
}

/** Invoke the exact Host endpoint the Client's `remote.commands.execute` reaches. */
export async function callPanelGateway(ctx, agent, payload) {
  const line = `/${PANEL_COMMAND} ${JSON.stringify(payload)}`
  const value = await ctx.typertGateway.invoke({
    namespace: 'commands',
    method: 'execute',
    args: { agentId: agent.id, line, submittedAttachments: [] },
    peer: ctx.connection.browserPeer,
    signal: new AbortController().signal,
  })
  return value
}
