/**
 * Scenario builders for the real-Host run-recovery tests. They create real
 * Workspaces, Git worktrees and scripted Worker Sessions, then simulate a Host
 * crash by leaving the Task ticket `running` with its Worker reference.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openRealHost } from './host.mjs'
import { callTool, createWorkbenchWorkspace, runGit } from './workspace-fixture.mjs'
import { emitText, scriptedWorker, ticketBody } from './workspace-run-script.mjs'

export const WORKSPACE_TOOL = 'superagent_workspace'
export const TASK_TOOL = 'superagent_task'
export const WORKER_TOOL = 'superagent_worker'
export const RECOVER_TOOL = 'superagent_recover'
const MAX_DEPTH_PATCH = `- id: subagent
  config:
    maxDepth: 2
`

let adapterCounter = 0

export function nextProvider(label) {
  adapterCounter += 1
  return `recover-${label}-${adapterCounter}`
}

export async function loadLlmAdapter(host) {
  const module = await import(pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href)
  return module.LlmAdapter
}

export function registerAdapter(ctx, LlmAdapter, provider, handler) {
  const calls = []
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      calls.push(options)
      yield* handler(options)
    }
  }
  ctx.llm.registerAdapter([provider], new ScriptedAdapter())
  return calls
}

export async function openPluginHost(options = {}) {
  const host = await openRealHost({
    ...(options.home === undefined ? { keepHome: true } : { home: options.home }),
    extraPatch: MAX_DEPTH_PATCH,
  })
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  const fiber = await host.ctx.plugin(pluginModule, pluginModule.Config(options.config ?? {}))
  return { ...host, pluginModule, fiber }
}

export async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

export async function createBoundWorkspace(host, label, slots, provider) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const workspace = join(base, 'workspace')
  const repos = slots.map((slot, index) => ({
    slot,
    main: join(base, `${slot}-main`),
    branch: `feature/${label}-${index}`,
  }))
  await createWorkbenchWorkspace(workspace, { title: `${label} workbench`, repos })
  const handle = await host.ctx.agents.create({
    sessionId: `${label}-main`,
    meta: { cwd: base },
    agentOptions: { provider, model: 'fake-model' },
  })
  const entered = await callTool(host.ctx, handle.agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return {
    base,
    workspace: await realpath(workspace),
    repos,
    agent: handle.agent,
    handle,
  }
}

export async function writeTicket(workspace, feature, fileName, content) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
}

export function plan(feature, number, slots = ['repo-a'], overrides = {}) {
  return {
    task: `${feature}/${number}`,
    goal: 'Build the header widget.',
    acceptance: ['The header renders the blue widget.', 'The test command passes.'],
    nonGoals: ['Do not change unrelated components.'],
    readOnly: false,
    repos: slots.map(slot => ({
      repo: slot,
      writablePaths: [`src/task-${number}.ts`],
      writableModules: ['widget'],
      testEnvironment: 'pnpm test',
      testEvidence: 'pnpm test passes',
    })),
    facts: [],
    permissions: {
      tools: ['read', 'write', 'bash'],
      skills: [],
      readBoundary: ['Read the assigned task worktree and Workspace docs.'],
      writeBoundary: ['Write only the listed paths in the assigned task worktree.'],
      whenToReportOrAsk: ['Ask the Domain Lead before widening the scope.'],
    },
    ...overrides,
  }
}

export async function writeRunningRunState(host, workspace, feature, planningSessionId, entries) {
  const { WorkspaceRunStore, workspaceRunStateKey } = await import(
    pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href
  )
  const now = new Date().toISOString()
  const tasks = {}
  for (const entry of entries) {
    tasks[entry.taskId] = {
      taskId: entry.taskId,
      attempts: 1,
      lastWorker: entry.workerId,
      execution: 'running',
    }
  }
  await new WorkspaceRunStore().run(async (state) => {
    state.runs[workspaceRunStateKey(workspace, feature)] = {
      workspace,
      feature,
      planningSessionId,
      status: 'running',
      startedAt: now,
      updatedAt: now,
      maxConcurrent: 3,
      tasks,
    }
  })
}

export async function readRunState(host, workspace, feature) {
  const { WorkspaceRunStore, workspaceRunStateKey } = await import(
    pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href
  )
  const state = await new WorkspaceRunStore().read()
  return state.runs[workspaceRunStateKey(workspace, feature)]
}

export function crashTicketToRunning(original, workerId) {
  return original.replace(
    '**Status:** ready-for-agent\n\n**Execution:** pending\n',
    `**Status:** ready-for-agent\n\n**Execution:** running\n\n**Worker:** ${workerId}\n\n**Reports:** none\n\n## Executions\n\n<!-- Execution reports append below this line. -->\n\n`,
  )
}

export async function prepareNoReportRunningTask(label, { uncommitted = false, extraTickets = [], keepRecordedReport = false } = {}) {
  const provider = nextProvider(label)
  const firstHost = await openPluginHost()
  let home
  try {
    home = firstHost.home
    const LlmAdapter = await loadLlmAdapter(firstHost)
    registerAdapter(firstHost.ctx, LlmAdapter, provider, async function* () {
      yield* emitText('finished without a structured Report')
    })
    const bound = await createBoundWorkspace(firstHost, label, ['repo-a'], provider)
    const feature = 'demo'
    const original = ticketBody('01', 'Build widget')
    const ticketPath = await writeTicket(bound.workspace, feature, '01-build-widget.md', original)
    const created = await callTool(firstHost.ctx, bound.agent, TASK_TOOL, {
      action: 'create_worktree',
      feature,
      task: `${feature}/01`,
      repos: ['repo-a'],
    })
    assert.equal(created.isError, false, created.text)
    const dispatched = await callTool(firstHost.ctx, bound.agent, WORKER_TOOL, {
      feature,
      ...plan(feature, '01'),
    })
    assert.equal(dispatched.isError, false, dispatched.text)
    assert.equal(dispatched.result.value.outcome, 'invalid-report')
    const workerId = dispatched.result.value.worker

    if (keepRecordedReport) {
      // Simulate the Host dying after T12 appended the failed Report but before
      // the execution state left running.
      const forced = await callTool(firstHost.ctx, bound.agent, TASK_TOOL, {
        action: 'set_execution',
        feature,
        task: `${feature}/01`,
        state: 'running',
        worker: workerId,
      })
      assert.equal(forced.isError, false, forced.text)
    } else {
      // Simulate the Host dying after the Worker was reserved and before its
      // Report was recorded: the ticket is `running` with the Worker id only.
      await writeFile(ticketPath, crashTicketToRunning(original, workerId), 'utf8')
    }
    const requirementPath = join(bound.workspace, 'repo-a')
    const taskWorktree = join(bound.workspace, '.scratch', feature, 'worktrees', '01-build-widget', 'repo-a')
    if (uncommitted) {
      await writeFile(join(taskWorktree, 'UNCOMMITTED.txt'), 'do not delete this uncommitted work\n', 'utf8')
      await writeFile(join(requirementPath, 'REQUIREMENT-UNCOMMITTED.txt'), 'keep this too\n', 'utf8')
    }
    const requirementHead = runGit(['rev-parse', 'HEAD'], requirementPath).trim()
    const extraTicketPaths = {}
    for (const extra of extraTickets) {
      const path = await writeTicket(bound.workspace, feature, extra.fileName, extra.content)
      extraTicketPaths[extra.fileName] = path
    }
    await writeRunningRunState(firstHost, bound.workspace, feature, `${label}-main`, [{ taskId: `${feature}/01`, workerId }])
    const runState = await readRunState(firstHost, bound.workspace, feature)
    await firstHost.ctx.sessionPersistence.flush()
    await bound.handle.dispose()
    return {
      home,
      provider,
      base: bound.base,
      workspace: bound.workspace,
      feature,
      ticketPath,
      planningSessionId: `${label}-main`,
      workerId,
      requirementPath,
      requirementHead,
      taskWorktree,
      runState,
      extraTicketPaths,
    }
  } catch (error) {
    await rm(home ?? firstHost.home, { recursive: true, force: true })
    throw error
  } finally {
    await firstHost.close()
  }
}

export async function prepareValidReportRunningTasks(label, plans) {
  const provider = nextProvider(label)
  const firstHost = await openPluginHost()
  let home
  try {
    home = firstHost.home
    const LlmAdapter = await loadLlmAdapter(firstHost)
    const behaviors = Object.fromEntries(plans.map(entry => [entry.taskId, {
      reports: [entry.report],
      commit: entry.commit !== false,
    }]))
    registerAdapter(firstHost.ctx, LlmAdapter, provider, scriptedWorker(behaviors))
    const slots = [...new Set(plans.flatMap(entry => entry.slots ?? ['repo-a']))]
    const bound = await createBoundWorkspace(firstHost, label, slots, provider)
    const feature = 'demo'
    const tasks = []
    for (const entry of plans) {
      const number = entry.taskId.split('/').pop()
      const original = ticketBody(number, `Task ${number}`)
      const ticketPath = await writeTicket(bound.workspace, feature, `${number}-task-${number}.md`, original)
      const created = await callTool(firstHost.ctx, bound.agent, TASK_TOOL, {
        action: 'create_worktree',
        feature,
        task: entry.taskId,
        repos: entry.slots ?? ['repo-a'],
      })
      assert.equal(created.isError, false, created.text)
      const dispatched = await callTool(firstHost.ctx, bound.agent, WORKER_TOOL, {
        feature,
        ...plan(feature, number, entry.slots ?? ['repo-a']),
      })
      assert.equal(dispatched.isError, false, dispatched.text)
      assert.equal(dispatched.result.value.outcome, entry.report.status)
      const workerId = dispatched.result.value.worker
      if (entry.afterDispatch !== undefined) {
        await entry.afterDispatch({ workspace: bound.workspace, feature, taskId: entry.taskId, workerId, number })
      }
      if (entry.keepRecordedReport === true) {
        // Crash after the Worker Report was appended but before the Task
        // execution left running: keep the recorded Report and force running.
        const forced = await callTool(firstHost.ctx, bound.agent, TASK_TOOL, {
          action: 'set_execution',
          feature,
          task: entry.taskId,
          state: 'running',
          worker: workerId,
        })
        assert.equal(forced.isError, false, forced.text)
      } else {
        // Crash before the Worker Report was recorded: keep the real Worker
        // Session log, reset the ticket to running with its Worker id only.
        await writeFile(ticketPath, crashTicketToRunning(original, workerId), 'utf8')
      }
      tasks.push({
        taskId: entry.taskId,
        ticketPath,
        workerId,
        report: entry.report,
        taskRoot: join(bound.workspace, '.scratch', feature, 'worktrees', `${number}-task-${number}`),
      })
    }
    const requirementPath = join(bound.workspace, 'repo-a')
    const requirementHead = runGit(['rev-parse', 'HEAD'], requirementPath).trim()
    const requirementPaths = Object.fromEntries(slots.map(slot => [slot, join(bound.workspace, slot)]))
    const requirementHeads = Object.fromEntries(slots.map(slot => [
      slot, runGit(['rev-parse', 'HEAD'], requirementPaths[slot]).trim(),
    ]))
    const requirementCommitCounts = Object.fromEntries(slots.map(slot => [
      slot, runGit(['rev-list', '--count', 'HEAD'], requirementPaths[slot]).trim(),
    ]))
    await writeRunningRunState(firstHost, bound.workspace, feature, `${label}-main`,
      tasks.map(task => ({ taskId: task.taskId, workerId: task.workerId })))
    const runState = await readRunState(firstHost, bound.workspace, feature)
    await firstHost.ctx.sessionPersistence.flush()
    await bound.handle.dispose()
    return {
      home,
      provider,
      base: bound.base,
      workspace: bound.workspace,
      feature,
      tasks,
      requirementPath,
      requirementHead,
      requirementPaths,
      requirementHeads,
      requirementCommitCounts,
      planningSessionId: `${label}-main`,
      runState,
    }
  } catch (error) {
    await rm(home ?? firstHost.home, { recursive: true, force: true })
    throw error
  } finally {
    await firstHost.close()
  }
}

export async function resumeMain(host, planningSessionId, provider) {
  const resumed = await host.ctx.agents.resume({
    resumeSessionId: planningSessionId,
    agentOptions: { provider, model: 'fake-model' },
  })
  return resumed
}
