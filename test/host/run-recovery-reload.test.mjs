import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { callTool, runGit } from './helpers/workspace-fixture.mjs'
import { emitText, ticketBody } from './helpers/workspace-run-script.mjs'
import {
  RECOVER_TOOL,
  TASK_TOOL,
  WORKER_TOOL,
  crashTicketToRunning,
  createBoundWorkspace,
  loadLlmAdapter,
  nextProvider,
  openPluginHost,
  pathExists,
  plan,
  prepareNoReportRunningTask,
  readRunState,
  registerAdapter,
  resumeMain,
  writeRunningRunState,
  writeTicket,
} from './helpers/run-recovery-scenario.mjs'

test('recovery works after a plugin reload on the same Host', async () => {
  const host = await openPluginHost()
  try {
    const LlmAdapter = await loadLlmAdapter(host)
    const provider = nextProvider('plugin-reload')
    registerAdapter(host.ctx, LlmAdapter, provider, async function* () {
      yield* emitText('finished without a structured Report')
    })
    const label = 'plugin-reload'
    const bound = await createBoundWorkspace(host, label, ['repo-a'], provider)
    const feature = 'demo'
    const original = ticketBody('01', 'Build widget')
    const ticketPath = await writeTicket(bound.workspace, feature, '01-build-widget.md', original)
    const created = await callTool(host.ctx, bound.agent, TASK_TOOL, {
      action: 'create_worktree',
      feature,
      task: `${feature}/01`,
      repos: ['repo-a'],
    })
    assert.equal(created.isError, false, created.text)
    const dispatched = await callTool(host.ctx, bound.agent, WORKER_TOOL, {
      feature,
      ...plan(feature, '01'),
    })
    assert.equal(dispatched.isError, false, dispatched.text)
    const workerId = dispatched.result.value.worker
    await writeFile(ticketPath, crashTicketToRunning(original, workerId), 'utf8')
    await writeRunningRunState(host, bound.workspace, feature, `${label}-main`, [
      { taskId: `${feature}/01`, workerId },
    ])
    await host.ctx.sessionPersistence.flush()

    // Unload the plugin and load a fresh instance on the same live Host. All
    // process-local run state is gone; only the files and Worker Session log remain.
    await host.fiber.dispose()
    host.fiber = await host.ctx.plugin(host.pluginModule, host.pluginModule.Config({}))
    assert.ok(
      host.ctx.tools.getAll(bound.agent).some(entry => entry.name === RECOVER_TOOL),
      'the reloaded plugin registers the recovery tool again',
    )

    const started = []
    const release = host.ctx.on('subagent/start', info => { started.push(info) }, { global: true })
    let recovered
    try {
      recovered = await callTool(host.ctx, bound.agent, RECOVER_TOOL, { feature })
    } finally {
      release()
    }
    assert.equal(recovered.isError, false, recovered.text)
    assert.equal(recovered.result.value.tasks.length, 1)
    assert.equal(recovered.result.value.tasks[0].outcome, 'failed')
    assert.equal(started.length, 0, 'plugin-reload recovery launches no Worker')
    const ticket = await readFile(ticketPath, 'utf8')
    assert.match(ticket, /^\*\*Status:\*\* ready-for-agent$/m)
    assert.match(ticket, /^\*\*Execution:\*\* failed$/m)
    assert.equal(await pathExists(join(bound.workspace, '.scratch', 'demo', 'worktrees', '01-build-widget', 'repo-a')), true)
    assert.equal(
      runGit(['branch', '--list', 'task/demo/01-build-widget'], join(bound.workspace, 'repo-a')).trim().includes('task/demo/01-build-widget'),
      true,
    )
    const runState = await readRunState(host, bound.workspace, feature)
    assert.equal(runState?.status, 'stopped')
  } finally {
    await host.close()
    await rm(host.home, { recursive: true, force: true })
  }
})

test('recovery does not duplicate an already recorded failed Report and fails a missing Worker Session', async () => {
  const feature = 'demo'
  const scenario = await prepareNoReportRunningTask('existing-failed', {
    keepRecordedReport: true,
    extraTickets: [{
      fileName: '02-missing-session.md',
      content: crashTicketToRunning(ticketBody('02', 'Missing worker'), 'gone-worker-session'),
    }],
  })
  const secondHost = await openPluginHost({ home: scenario.home })
  const resumed = await resumeMain(secondHost, scenario.planningSessionId, scenario.provider)
  try {
    const release = secondHost.ctx.on('subagent/start', () => {
      throw new Error('recovery must never launch a Worker')
    }, { global: true })
    let recovered
    try {
      recovered = await callTool(secondHost.ctx, resumed.agent, RECOVER_TOOL, { feature })
    } finally {
      release()
    }
    assert.equal(recovered.isError, false, recovered.text)
    const value = recovered.result.value
    assert.deepEqual(value.runningTaskIds, ['demo/01', 'demo/02'])
    assert.equal(value.tasks.length, 2)
    const byId = Object.fromEntries(value.tasks.map(task => [task.taskId, task]))

    const ticket01 = await readFile(scenario.ticketPath, 'utf8')
    assert.match(ticket01, /^\*\*Status:\*\* ready-for-agent$/m)
    assert.match(ticket01, /^\*\*Execution:\*\* failed$/m)
    assert.match(ticket01, /^\*\*Reports:\*\* 1:failed$/m)
    assert.equal((ticket01.match(/^### Execution /gmu) ?? []).length, 1,
      'the failed Report T12 already appended is reused, not duplicated')
    assert.equal(byId['demo/01'].outcome, 'failed')
    assert.equal(byId['demo/01'].execution, 'failed')

    const ticket02 = await readFile(scenario.extraTicketPaths['02-missing-session.md'], 'utf8')
    assert.match(ticket02, /^\*\*Status:\*\* ready-for-agent$/m)
    assert.match(ticket02, /^\*\*Execution:\*\* failed$/m)
    assert.match(ticket02, /^\*\*Reports:\*\* 1:failed$/m)
    assert.match(ticket02, /^- \*\*Reference:\*\* worker-session:gone-worker-session$/mu)
    assert.equal(byId['demo/02'].outcome, 'failed')
    assert.equal(byId['demo/02'].execution, 'failed')
    assert.match(byId['demo/02'].problem ?? '', /cannot be read|Worker Session/iu)
    assert.ok(byId['demo/02'].followUp.length > 0)
    assert.equal(
      await pathExists(join(scenario.workspace, '.scratch', 'demo', 'worktrees', '02-missing-session')),
      false,
      'recovery invents no worktree for a missing Worker Session',
    )
    assert.equal(await pathExists(scenario.taskWorktree), true)
    assert.equal(runGit(['rev-parse', 'HEAD'], scenario.requirementPath).trim(), scenario.requirementHead)
  } finally {
    await resumed.dispose()
    await secondHost.close()
    await rm(scenario.home, { recursive: true, force: true })
  }
})
