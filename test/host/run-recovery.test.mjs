import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { callTool, runGit } from './helpers/workspace-fixture.mjs'
import { report as workerReport } from './helpers/workspace-run-script.mjs'
import {
  RECOVER_TOOL,
  openPluginHost,
  pathExists,
  prepareNoReportRunningTask,
  prepareValidReportRunningTasks,
  readRunState,
  resumeMain,
} from './helpers/run-recovery-scenario.mjs'

test('no Report after a Host restart fails the running Task and preserves the scene', async () => {
  const scenario = await prepareNoReportRunningTask('no-report', { uncommitted: true })
  const secondHost = await openPluginHost({ home: scenario.home })
  const resumed = await resumeMain(secondHost, scenario.planningSessionId, scenario.provider)
  try {
    const started = []
    const release = secondHost.ctx.on('subagent/start', info => {
      started.push(info)
    }, { global: true })
    let recovered
    try {
      recovered = await callTool(secondHost.ctx, resumed.agent, RECOVER_TOOL, {
        feature: scenario.feature,
      })
    } finally {
      release()
    }
    assert.equal(recovered.isError, false, recovered.text)
    const value = recovered.result.value
    assert.equal(value.feature, scenario.feature)
    assert.equal(value.tasks.length, 1, 'one running Task is recovered')
    const task = value.tasks[0]
    assert.equal(task.taskId, 'demo/01')
    assert.equal(task.outcome, 'failed')
    assert.equal(task.previousExecution, 'running')
    assert.equal(task.execution, 'failed')
    assert.equal(task.reportStatus, 'failed')
    assert.equal(task.worker, scenario.workerId)
    assert.equal(task.preservedTaskRoot, join(scenario.workspace, '.scratch', 'demo', 'worktrees', '01-build-widget'))
    assert.equal(task.preservedBranch, 'task/demo/01-build-widget')
    assert.ok(task.followUp.length > 0, 'the human follow-up condition is explicit')
    assert.ok(
      task.followUp.some(line => /preserv|worktree|branch/iu.test(line)),
      'the preserved scene is named for the human',
    )
    assert.ok(
      task.followUp.some(line => /dispatch|merge|clean/iu.test(line)),
      'the recovery promises no second dispatch, merge, or cleanup',
    )

    const ticket = await readFile(scenario.ticketPath, 'utf8')
    assert.match(ticket, /^\*\*Status:\*\* ready-for-agent$/m, 'triage Status is unchanged')
    assert.match(ticket, /^\*\*Execution:\*\* failed$/m)
    assert.match(ticket, /^\*\*Worker:\*\* none$/m)
    assert.match(ticket, /^\*\*Reports:\*\* 1:failed$/m)
    assert.equal((ticket.match(/^### Execution /gmu) ?? []).length, 1, 'one failed recovery Report is appended')
    assert.match(ticket, new RegExp(`^- \\*\\*Worker:\\*\\* ${scenario.workerId}$`, 'mu'))
    assert.match(ticket, /^- \*\*Reference:\*\* worker-session:/mu)
    assert.equal(ticket.includes('integration:'), false, 'recovery never merges')

    assert.equal(await pathExists(join(scenario.taskWorktree, 'UNCOMMITTED.txt')), true,
      'uncommitted task worktree content is preserved')
    assert.equal(
      await readFile(join(scenario.taskWorktree, 'UNCOMMITTED.txt'), 'utf8'),
      'do not delete this uncommitted work\n',
    )
    assert.equal(
      await readFile(join(scenario.requirementPath, 'REQUIREMENT-UNCOMMITTED.txt'), 'utf8'),
      'keep this too\n',
      'uncommitted requirement worktree content is preserved',
    )
    assert.equal(await pathExists(join(scenario.workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), true)
    assert.equal(
      runGit(['branch', '--list', 'task/demo/01-build-widget'], scenario.requirementPath).trim().includes('task/demo/01-build-widget'),
      true,
      'the task branch is preserved',
    )
    assert.equal(runGit(['rev-parse', 'HEAD'], scenario.requirementPath).trim(), scenario.requirementHead,
      'recovery does not create a merge commit')
    assert.equal(started.length, 0, 'recovery never launches a Worker')

    const runState = await readRunState(secondHost, scenario.workspace, scenario.feature)
    assert.equal(runState?.status, 'stopped', 'the interrupted run state is reconciled')
    assert.equal(runState?.stopReason, 'host-restart-recovery')
    assert.equal(runState?.tasks['demo/01']?.execution, 'failed')
    assert.equal(runState?.tasks['demo/01']?.lastWorker, scenario.workerId)
  } finally {
    await resumed.dispose()
    await secondHost.close()
    await rm(scenario.home, { recursive: true, force: true })
  }
})

test('valid final Reports after a Host restart are recorded and mapped without merge or cleanup', async () => {
  const blockedReport = workerReport({
    status: 'blocked',
    artifacts: [],
    verification: [],
    unresolved: ['A dependency is missing.'],
    continuation: 'Stop and preserve the scene; the dependency needs follow-up.',
  })
  const scenario = await prepareValidReportRunningTasks('valid-report', [
    { taskId: 'demo/01', report: workerReport() },
    { taskId: 'demo/02', report: blockedReport, commit: false },
  ])
  const secondHost = await openPluginHost({ home: scenario.home })
  const resumed = await resumeMain(secondHost, scenario.planningSessionId, scenario.provider)
  try {
    const release = secondHost.ctx.on('subagent/start', () => {
      throw new Error('recovery must never launch a Worker')
    }, { global: true })
    let recovered
    try {
      recovered = await callTool(secondHost.ctx, resumed.agent, RECOVER_TOOL, {
        feature: scenario.feature,
      })
    } finally {
      release()
    }
    assert.equal(recovered.isError, false, recovered.text)
    const value = recovered.result.value
    assert.deepEqual(value.runningTaskIds, ['demo/01', 'demo/02'])
    assert.equal(value.tasks.length, 2)
    const byId = Object.fromEntries(value.tasks.map(task => [task.taskId, task]))

    const doneTicket = await readFile(scenario.tasks[0].ticketPath, 'utf8')
    assert.match(doneTicket, /^\*\*Status:\*\* ready-for-agent$/m)
    assert.match(doneTicket, /^\*\*Execution:\*\* review$/m, 'a done Report enters review, not done')
    assert.match(doneTicket, /^\*\*Worker:\*\* none$/m)
    assert.match(doneTicket, /^\*\*Reports:\*\* 1:done$/m)
    assert.match(doneTicket, /^- \*\*Status:\*\* done$/mu)
    assert.match(doneTicket, /^- \*\*Reference:\*\* worker-session:/mu)
    assert.match(doneTicket, /^- \*\*Verification:\*\*$/mu)
    assert.match(doneTicket, /^  - pnpm test passes$/mu)
    assert.equal(doneTicket.includes('integration:'), false, 'recovery never appends integration')
    assert.equal(byId['demo/01'].outcome, 'recorded')
    assert.equal(byId['demo/01'].reportStatus, 'done')
    assert.equal(byId['demo/01'].execution, 'review')

    const blockedTicket = await readFile(scenario.tasks[1].ticketPath, 'utf8')
    assert.match(blockedTicket, /^\*\*Status:\*\* ready-for-agent$/m)
    assert.match(blockedTicket, /^\*\*Execution:\*\* blocked$/m)
    assert.match(blockedTicket, /^\*\*Reports:\*\* 1:blocked$/m)
    assert.equal(byId['demo/02'].outcome, 'recorded')
    assert.equal(byId['demo/02'].reportStatus, 'blocked')
    assert.equal(byId['demo/02'].execution, 'blocked')
    assert.ok(byId['demo/02'].followUp.some(line => /inspect|follow/iu.test(line)))

    for (const task of scenario.tasks) {
      assert.equal(await pathExists(join(task.taskRoot, 'repo-a')), true,
        `Task ${task.taskId} worktree is preserved`)
    }
    assert.equal(
      runGit(['branch', '--list', 'task/demo/01-task-01'], scenario.requirementPath).trim().includes('task/demo/01-task-01'),
      true,
    )
    assert.equal(
      runGit(['branch', '--list', 'task/demo/02-task-02'], scenario.requirementPath).trim().includes('task/demo/02-task-02'),
      true,
    )
    assert.equal(runGit(['rev-parse', 'HEAD'], scenario.requirementPath).trim(), scenario.requirementHead,
      'no merge commit is created by recovery')
    assert.equal(await pathExists(join(scenario.requirementPath, 'src', 'task-01.ts')), false,
      'the recovered review Task is not integrated')

    const runState = await readRunState(secondHost, scenario.workspace, scenario.feature)
    assert.equal(runState?.status, 'stopped')
    assert.equal(runState?.tasks['demo/01']?.execution, 'review')
    assert.equal(runState?.tasks['demo/02']?.execution, 'blocked')
  } finally {
    await resumed.dispose()
    await secondHost.close()
    await rm(scenario.home, { recursive: true, force: true })
  }
})

test('partial integration is never rolled back or extended by recovery', async () => {
  const feature = 'demo'
  const branch = 'task/demo/01-task-01'
  let partialMergedHead
  let partialMergedCount
  const scenario = await prepareValidReportRunningTasks('partial-merge', [
    {
      taskId: 'demo/01',
      slots: ['repo-a', 'repo-b'],
      report: workerReport(),
      keepRecordedReport: true,
      afterDispatch: async ({ workspace, taskId, number }) => {
        const requirementA = join(workspace, 'repo-a')
        runGit(['merge', '--no-ff', '--no-edit', branch], requirementA)
        const mergedHead = runGit(['rev-parse', 'HEAD'], requirementA).trim()
        const mergeCount = Number(runGit(['rev-list', '--count', '--merges', 'HEAD'], requirementA).trim())
        partialMergedHead = mergedHead
        partialMergedCount = mergeCount
      },
    },
  ])
  const scenarioWithSlots = scenario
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
    assert.equal(value.tasks.length, 1)
    const task = value.tasks[0]
    assert.equal(task.taskId, 'demo/01')
    assert.equal(task.execution, 'review')
    assert.equal(task.outcome, 'recorded')
    assert.equal(task.partialIntegration, true, 'partial integration is called out')
    assert.deepEqual(task.alreadyIntegratedRepos, ['repo-a'])
    assert.deepEqual(task.pendingIntegrationRepos, ['repo-b'])
    assert.ok(
      task.followUp.some(line => /partial|already merged|not.*roll|verify/iu.test(line)),
      'the partial integration follow-up is explicit',
    )

    const ticket = await readFile(scenario.tasks[0].ticketPath, 'utf8')
    assert.match(ticket, /^\*\*Execution:\*\* review$/m)
    assert.match(ticket, /^\*\*Reports:\*\* 1:done$/m)
    assert.equal((ticket.match(/^### Execution /gmu) ?? []).length, 1,
      'the already recorded Report is not appended twice')
    assert.equal(ticket.includes('integration:'), false, 'recovery does not integrate any repo')

    assert.equal(
      runGit(['rev-parse', 'HEAD'], scenario.requirementPaths['repo-a']).trim(),
      partialMergedHead,
      'the already merged commit is not rolled back',
    )
    assert.equal(
      Number(runGit(['rev-list', '--count', '--merges', 'HEAD'], scenario.requirementPaths['repo-a']).trim()),
      partialMergedCount,
      'no second merge commit is created for repo-a',
    )
    assert.equal(
      runGit(['rev-parse', 'HEAD'], scenario.requirementPaths['repo-b']).trim(),
      scenario.requirementHeads['repo-b'],
      'the remaining repository is not merged by recovery',
    )
    assert.equal(await pathExists(join(scenario.tasks[0].taskRoot, 'repo-a')), true)
    assert.equal(await pathExists(join(scenario.tasks[0].taskRoot, 'repo-b')), true)
    assert.equal(
      runGit(['branch', '--list', branch], scenario.requirementPaths['repo-a']).trim().includes(branch),
      true,
    )
  } finally {
    await resumed.dispose()
    await secondHost.close()
    await rm(scenario.home, { recursive: true, force: true })
  }
})

test('repeated recovery is idempotent, skips done Tasks, and rejects Workers', async () => {
  const doneTicket = `# 02: Already done

**What to build:** Already delivered.

**Blocked by:** None

**Status:** resolved

**Execution:** done

**Worker:** none

**Reports:** 1:done; 2:done

## Executions

### Execution 1

- **Status:** done
- **Worker:** worker-done
- **Time:** 2026-01-01T00:00:00.000Z
- **Reference:** worker-session:worker-done
- **Verification:**
  - pnpm test passes
- **Continuation:** Ready for integration.

### Execution 2

- **Status:** done
- **Worker:** none
- **Time:** 2026-01-01T00:01:00.000Z
- **Reference:** integration:demo/02
- **Verification:**
  - merged and verified
- **Continuation:** Task integrated.
`
  const scenario = await prepareNoReportRunningTask('repeat-idempotent', {
    extraTickets: [{ fileName: '02-already-done.md', content: doneTicket }],
  })
  const secondHost = await openPluginHost({ home: scenario.home })
  const resumed = await resumeMain(secondHost, scenario.planningSessionId, scenario.provider)
  try {
    const started = []
    const release = secondHost.ctx.on('subagent/start', info => { started.push(info) }, { global: true })
    let first
    let second
    try {
      first = await callTool(secondHost.ctx, resumed.agent, RECOVER_TOOL, { feature: scenario.feature })
      assert.equal(first.isError, false, first.text)
      const doneBefore = await readFile(scenario.extraTicketPaths['02-already-done.md'], 'utf8')
      assert.equal(doneBefore, doneTicket, 'an already done Task is not rewritten')
      assert.ok(first.result.value.skipped.some(entry => entry.taskId === 'demo/02' && entry.execution === 'done'))
      assert.deepEqual(first.result.value.tasks.map(task => task.taskId), ['demo/01'])

      const ticketAfterFirst = await readFile(scenario.ticketPath, 'utf8')
      assert.equal((ticketAfterFirst.match(/^### Execution /gmu) ?? []).length, 1)
      const ledgerAfterFirst = await readFile(join(scenario.workspace, 'docs', 'notes', 'context.md'), 'utf8')
      assert.match(ledgerAfterFirst, /- \*\*Author\*\*: run-recovery/)
      assert.match(ledgerAfterFirst, /- \*\*Origin\*\*: agent-inferred/)
      assert.match(ledgerAfterFirst, /- \*\*Status\*\*: pending/)
      assert.match(ledgerAfterFirst, /Task demo\/01 recovered after a Host restart or plugin reload/)
      const headAfterFirst = runGit(['rev-parse', 'HEAD'], scenario.requirementPath).trim()
      const countAfterFirst = runGit(['rev-list', '--count', '--all'], scenario.requirementPath).trim()

      second = await callTool(secondHost.ctx, resumed.agent, RECOVER_TOOL, { feature: scenario.feature })
      assert.equal(second.isError, false, second.text)
      assert.deepEqual(second.result.value.runningTaskIds, [])
      assert.deepEqual(second.result.value.tasks, [])
      assert.ok(second.result.value.skipped.some(entry => entry.taskId === 'demo/01' && entry.execution === 'failed'))
      assert.ok(second.result.value.skipped.some(entry => entry.taskId === 'demo/02' && entry.execution === 'done'))
      assert.equal(second.result.value.runStateReconciled, false)
      assert.equal(await readFile(scenario.ticketPath, 'utf8'), ticketAfterFirst,
        'the second recovery does not append another Report')
      assert.equal(
        await readFile(join(scenario.workspace, 'docs', 'notes', 'context.md'), 'utf8'),
        ledgerAfterFirst,
        'the second recovery does not append another Context record',
      )
      assert.equal(await readFile(scenario.extraTicketPaths['02-already-done.md'], 'utf8'), doneTicket)
      assert.equal(runGit(['rev-parse', 'HEAD'], scenario.requirementPath).trim(), headAfterFirst,
        'no merge or rollback on repeated recovery')
      assert.equal(runGit(['rev-list', '--count', '--all'], scenario.requirementPath).trim(), countAfterFirst)
      assert.equal(await pathExists(scenario.taskWorktree), true, 'no cleanup on repeated recovery')
    } finally {
      release()
    }
    assert.equal(started.length, 0, 'no Worker is launched by either recovery call')
    const runState = await readRunState(secondHost, scenario.workspace, scenario.feature)
    assert.equal(runState?.status, 'stopped')
    assert.equal(runState?.tasks['demo/01']?.execution, 'failed')

    // A Worker (subagent-origin) never sees or can invoke recovery.
    const workerHandle = await secondHost.ctx.agents.create({
      sessionId: 'recovery-worker',
      meta: { cwd: scenario.workspace, origin: 'subagent' },
      agentOptions: { provider: scenario.provider, model: 'fake-model' },
    })
    try {
      assert.equal(
        secondHost.ctx.tools.getAll(workerHandle.agent).some(entry => entry.name === RECOVER_TOOL),
        false,
        'the Worker tool list never contains the recovery tool',
      )
      const denied = await callTool(secondHost.ctx, workerHandle.agent, RECOVER_TOOL, { feature: scenario.feature })
      assert.equal(denied.isError, true)
      assert.match(denied.text, /Worker|subagent|unknown tool/i)
    } finally {
      await workerHandle.dispose()
    }

    // A normal Session that is not the bound planning Session is rejected by authority.
    const outsider = await secondHost.ctx.agents.create({
      sessionId: 'recovery-outsider',
      meta: { cwd: scenario.base },
      agentOptions: { provider: scenario.provider, model: 'fake-model' },
    })
    try {
      const rejected = await callTool(secondHost.ctx, outsider.agent, RECOVER_TOOL, { feature: scenario.feature })
      assert.equal(rejected.isError, true)
      assert.match(rejected.text, /planning Session|bound|Workspace/i)
    } finally {
      await outsider.dispose()
    }
  } finally {
    await resumed.dispose()
    await secondHost.close()
    await rm(scenario.home, { recursive: true, force: true })
  }
})
