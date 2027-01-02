/**
 * Real-filesystem fixtures and product-seam callers shared by Workspace entry
 * Host tests.
 */

import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, readlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Slash command the panel Client calls through `remote.commands.execute`. */
export const PANEL_COMMAND = 'superagent-workspace'

/**
 * Run one Git command with a deterministic identity and isolated from host gitconfig.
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
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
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

let cachedNodeBinary

/**
 * Resolve a lightweight standalone Node.js binary for child verification scripts.
 * Falling back to `process.execPath` keeps tests working if `node` is not on PATH,
 * while avoiding spawning the ~250MB Electron binary on every verification run.
 */
export function resolveNodeBinary() {
  if (cachedNodeBinary !== undefined) return cachedNodeBinary
  try {
    const resolved = execFileSync('node', ['-e', 'process.stdout.write(process.execPath)'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    cachedNodeBinary = resolved || process.execPath
  } catch {
    cachedNodeBinary = process.execPath
  }
  return cachedNodeBinary
}

let seedGitRepoPromise

async function ensureSeedGitRepo() {
  if (seedGitRepoPromise === undefined) {
    seedGitRepoPromise = (async () => {
      const seed = await mkdtemp(join(tmpdir(), 'superagent-git-seed-'))
      process.once('exit', () => {
        try {
          rmSync(seed, { recursive: true, force: true })
        } catch {
          // Best-effort cleanup of the process-local template repository.
        }
      })
      git(['init', '-q', '-b', 'main'], seed)
      await writeFile(join(seed, 'README.md'), '# fixture\n', 'utf8')
      git(['add', '.'], seed)
      git(['commit', '-q', '-m', 'initial'], seed)
      return seed
    })()
  }
  return seedGitRepoPromise
}

/** Create one ordinary Git repository with a committed file by cloning the process seed. */
export async function createGitRepo(directory) {
  const seed = await ensureSeedGitRepo()
  await cp(seed, directory, { recursive: true })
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

/** Execute one model-facing tool call directly, without panel emulation. */
export async function callToolDirect(ctx, agent, name, args) {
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

/**
 * Run one command-shaped top-level Workspace action as the panel does. This
 * keeps older setup fixtures working now that an ordinary unbound Session no
 * longer has the Agent workspace tool; direct role and guard behavior is
 * covered by role-tool-visibility.test.mjs.
 */
async function callPanelThroughToolShape(ctx, agent, payload) {
  const panel = await callPanel(ctx, agent, payload)
  let value = panel.value
  // The Agent tool wraps a migration preview/apply in `{ migration, wrote }`.
  // Mirror that wrapper when the legacy fixture used the tool as its setup
  // path; the production operation is still the same one the panel called.
  if (panel.ok && payload.action === 'migrate' && value?.preview !== undefined) {
    value = {
      action: 'migrate',
      message: value.message,
      migration: value.preview,
      ...(value.workspace === undefined ? {} : { workspace: value.workspace }),
      ...(value.binding === undefined ? {} : { binding: value.binding }),
      ...(value.repositories === undefined ? {} : { repositories: value.repositories }),
      wrote: value.preview.wrote,
    }
  }
  return {
    result: { isError: !panel.ok, value },
    text: panel.text,
    isError: !panel.ok,
  }
}

async function isBoundDomainLead(agent) {
  const { WorkspaceStore } = await import(pathToFileURL(join(process.cwd(), 'lib', 'workspace-store.js')).href)
  const state = await new WorkspaceStore().read()
  return Object.values(state.workspaces).some(record => record.planningSessionId === String(agent.id))
}

async function isPortfolioController(agent) {
  const { portfolioControllerScopes } = await import(pathToFileURL(join(process.cwd(), 'lib', 'portfolio-controller.js')).href)
  return portfolioControllerScopes.has(String(agent.id))
}

// Actions the real panel command accepts. The helper only stands in for the
// panel for these action shapes; tool-only actions (for example
// set-verify-config and set-delivery-summary) still traverse the real Agent
// tool guard, so their authorization tests remain meaningful.
const PANEL_WORKSPACE_ACTIONS = new Set([
  'list', 'overview', 'inspect', 'detect', 'create', 'import', 'enter', 'release',
  'init-status', 'init-claim', 'init-select', 'need-you', 'answer-task',
  'finalise-ticket', 'cancel-ticket', 'controller-session', 'add-repositories',
  'migrate', 'remove-repository', 'run-requirement', 'archive-feature',
  'unarchive-feature', 'settle-repair-request', 'notify-status', 'notify-on',
  'notify-off', 'notify-workspace', 'notify-quiet-hours', 'notify-quiet-hours-set',
  'controller-feishu-binding-status', 'controller-feishu-binding-bind',
  'controller-feishu-binding-unbind',
])

/** Execute one model-facing tool call as a real Agent. */
export async function callTool(ctx, agent, name, args) {
  if (
    agent !== undefined
    && agent.session?.header?.origin !== 'subagent'
    && name === 'superagent_workspace'
    && !(await isBoundDomainLead(agent))
    && !(await isPortfolioController(agent))
    && PANEL_WORKSPACE_ACTIONS.has(args?.action)
  ) {
    return await callPanelThroughToolShape(ctx, agent, args)
  }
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
  return await callToolDirect(ctx, agent, name, args)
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
