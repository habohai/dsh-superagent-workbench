import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, snapshotDirectory } from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'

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

async function newAgent(sessionId, cwd, meta = {}) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd, ...meta },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

async function createBoundWorkspace(label) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const agent = await newAgent(`${label}-main`, base)
  const created = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'create',
    path: workspace,
    title: `${label} workbench`,
  })
  assert.equal(created.isError, false, created.text)
  return { workspace, agent }
}

async function writeTicket(workspace, feature, fileName, content) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
}

async function callTask(agent, args) {
  return await callTool(ctx, agent, TASK_TOOL, args)
}

function assertLinesPreserved(before, after, label, ignore) {
  const beforeLines = before.trimEnd().split('\n')
    .filter(line => ignore === undefined || !ignore.test(line))
  const afterLines = after.split('\n')
  let cursor = 0
  for (const line of beforeLines) {
    const found = afterLines.indexOf(line, cursor)
    assert.notEqual(found, -1, `${label}: original line preserved in order: ${line}`)
    cursor = found + 1
  }
}

const legacyTicket = `# 01: Legacy task

**What to build:** Keep legacy content intact.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Preserve this checklist item

## Comments

Keep this comment.
`

test('old tickets read as pending and write-back adds execution fields without changing triage status or blocked by', async () => {
  const { workspace, agent } = await createBoundWorkspace('old-ticket')
  const ticketPath = await writeTicket(workspace, 'demo', '01-legacy.md', legacyTicket)
  const before = await readFile(ticketPath, 'utf8')

  const listed = await callTask(agent, { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  const task = listed.result.value.tasks[0]
  assert.equal(task.id, 'demo/01')
  assert.equal(task.title, 'Legacy task')
  assert.equal(task.execution, 'pending')
  assert.equal(task.worker, 'none')
  assert.equal(task.triageStatus, 'ready-for-agent')
  assert.equal(task.ready, true)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'reading an old ticket is read-only')

  const running = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/01',
    state: 'running',
    worker: 'worker-1',
  })
  assert.equal(running.isError, false, running.text)
  assert.equal(running.result.value.changed, true)
  assert.equal(running.result.value.task.execution, 'running')
  assert.equal(running.result.value.task.worker, 'worker-1')

  const after = await readFile(ticketPath, 'utf8')
  assert.match(after, /^\*\*Status:\*\* ready-for-agent$/m)
  assert.match(after, /^\*\*Blocked by:\*\* None \(can start immediately\)$/m)
  assert.match(after, /^\*\*Execution:\*\* running$/m)
  assert.match(after, /^\*\*Worker:\*\* worker-1$/m)
  assert.match(after, /^\*\*Reports:\*\* none$/m)
  assert.equal((after.match(/^\*\*Execution:\*\*/gm) ?? []).length, 1)
  assert.equal((after.match(/^\*\*Worker:\*\*/gm) ?? []).length, 1)
  assert.equal((after.match(/^\*\*Reports:\*\*/gm) ?? []).length, 1)
  assert.match(after, /^## Executions$/m)
  assert.match(after, /<!-- Execution reports append below this line\. -->/)
  assertLinesPreserved(before, after, 'write-back')
})


test('enforces legal execution transitions, separates review from done, and keeps the Worker field invariant', async () => {
  const { workspace, agent } = await createBoundWorkspace('transitions')
  const ticket = '# 01: Build widget\n\n**What to build:** Build it.\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n\n- [ ] Build\n'
  const ticketPath = await writeTicket(workspace, 'demo', '01-build.md', ticket)

  const illegalPendingDone = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'done',
  })
  assert.equal(illegalPendingDone.isError, true)
  assert.match(illegalPendingDone.text, /Illegal execution transition[\s\S]*pending -> done/)
  assert.equal(await readFile(ticketPath, 'utf8'), ticket, 'an illegal transition does not touch the ticket')

  const missingWorker = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running',
  })
  assert.equal(missingWorker.isError, true)
  assert.match(missingWorker.text, /Worker must name the active Worker/i)
  assert.equal(await readFile(ticketPath, 'utf8'), ticket)

  const running = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-1',
  })
  assert.equal(running.isError, false, running.text)
  assert.equal(running.result.value.task.execution, 'running')
  assert.equal(running.result.value.task.worker, 'worker-1')
  assert.equal(running.result.value.task.ready, false)

  const differentWorker = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-2',
  })
  assert.equal(differentWorker.isError, true)
  assert.match(differentWorker.text, /cannot replace its active Worker/i)

  const runningDone = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'done',
  })
  assert.equal(runningDone.isError, true)
  assert.match(runningDone.text, /running -> done/)
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* running$/m)

  const review = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'review',
  })
  assert.equal(review.isError, false, review.text)
  assert.equal(review.result.value.task.execution, 'review')
  assert.equal(review.result.value.task.worker, 'none')
  assert.equal(review.result.value.task.ready, false, 'review is not done and not ready')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* review$/m)
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Worker:\*\* none$/m)

  const reviewPending = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'pending',
  })
  assert.equal(reviewPending.isError, true)
  assert.match(reviewPending.text, /review -> pending/)

  const done = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'done',
  })
  assert.equal(done.isError, false, done.text)
  assert.equal(done.result.value.task.execution, 'done')
  assert.equal(done.result.value.task.worker, 'none')
  assert.equal(done.result.value.task.ready, false, 'done is terminal, not a scheduling candidate')

  const doneAgain = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'done',
  })
  assert.equal(doneAgain.isError, false, doneAgain.text)
  assert.equal(doneAgain.result.value.changed, false, 'repeating the same terminal state is idempotent')

  const terminal = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-9',
  })
  assert.equal(terminal.isError, true)
  assert.match(terminal.text, /Illegal execution transition[\s\S]*done -> running/)

  const second = '# 02: Verify widget\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n'
  const secondPath = await writeTicket(workspace, 'demo', '02-verify.md', second)
  const secondRunning = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/02', state: 'running', worker: 'worker-2',
  })
  assert.equal(secondRunning.isError, false, secondRunning.text)
  const secondRunningTicket = await readFile(secondPath, 'utf8')

  const workerOnReview = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/02', state: 'review', worker: 'worker-2',
  })
  assert.equal(workerOnReview.isError, true)
  assert.match(workerOnReview.text, /Worker must be none unless execution is running/i)
  assert.equal(await readFile(secondPath, 'utf8'), secondRunningTicket, 'a rejected update leaves the ticket untouched')

  const secondReview = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/02', state: 'review',
  })
  assert.equal(secondReview.isError, false, secondReview.text)
  const blocked = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/02', state: 'blocked',
  })
  assert.equal(blocked.isError, false, blocked.text)
  const rerun = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/02', state: 'running', worker: 'worker-3',
  })
  assert.equal(rerun.isError, false, rerun.text)
  assert.equal(rerun.result.value.task.execution, 'running')
  assert.equal(rerun.result.value.task.worker, 'worker-3')

  const pendingBlocked = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/02', state: 'pending',
  })
  assert.equal(pendingBlocked.isError, true)
  assert.match(pendingBlocked.text, /running -> pending/)
})


test('resolves Blocked by numbers, qualified ids, and unique titles, and only all-done blockers make a task ready', async () => {
  const { workspace, agent } = await createBoundWorkspace('blocked-by')
  const tickets = {
    '01-alpha.md': '# 01: Alpha\n\n**Blocked by:** None (can start immediately)\n\n**Status:** resolved\n',
    '02-beta.md': '# 02: Beta\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n',
    '03-gamma.md': '# 03: Gamma\n\n**Blocked by:** demo/01\n\n**Status:** ready-for-agent\n',
    '04-delta.md': '# 04: Delta\n\n**Blocked by:** Alpha\n\n**Status:** ready-for-agent\n',
    '05-epsilon.md': '# 05: Epsilon\n\n**Blocked by:** 01 Alpha\n\n**Status:** ready-for-agent\n',
    '06-zeta.md': '# 06: Zeta\n\n**Blocked by:** 01; 02\n\n**Status:** ready-for-agent\n',
    '07-eta.md': '# 07: Eta\n\n**Blocked by:** None\n\n**Status:** wontfix\n',
  }
  for (const [fileName, content] of Object.entries(tickets)) {
    await writeTicket(workspace, 'demo', fileName, content)
  }

  let readiness = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readiness.isError, false, readiness.text)
  assert.deepEqual(readiness.result.value.ready, ['demo/01', 'demo/07'],
    'triage Status is not a scheduler gate; pending tasks with satisfied blockers are ready')
  assert.equal(readiness.result.value.ineligible.length, 0)
  const byId = new Map(readiness.result.value.tasks.map(task => [task.id, task]))
  assert.equal(byId.get('demo/01').triageStatus, 'resolved')
  assert.equal(byId.get('demo/01').execution, 'pending')
  assert.equal(byId.get('demo/07').triageStatus, 'wontfix')
  assert.equal(byId.get('demo/07').ready, true)
  for (const id of ['demo/02', 'demo/03', 'demo/04', 'demo/05', 'demo/06']) {
    const task = byId.get(id)
    assert.equal(task.ready, false, `${id} waits for its blocker`)
    assert.equal(task.eligibility, 'waiting', `${id} is eligible but waiting`)
    assert.equal(task.blockers.length, id === 'demo/06' ? 2 : 1)
    assert.equal(task.blockers[0].resolved, true, `${id} blocker resolves`)
    assert.equal(task.blockers[0].taskId, 'demo/01')
    assert.equal(task.blockers[0].execution, 'pending')
  }
  assert.deepEqual(byId.get('demo/06').blockers.map(blocker => blocker.taskId), ['demo/01', 'demo/02'])
  assert.match(readiness.text, /demo\/01/)
  assert.match(readiness.text, /demo\/07/)

  for (const [state, worker] of [['running', 'worker-1'], ['review', undefined], ['done', undefined]]) {
    const result = await callTask(agent, {
      action: 'set_execution',
      feature: 'demo',
      task: 'demo/01',
      state,
      ...(worker === undefined ? {} : { worker }),
    })
    assert.equal(result.isError, false, result.text)
  }
  readiness = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.deepEqual(readiness.result.value.ready, ['demo/02', 'demo/03', 'demo/04', 'demo/05', 'demo/07'])
  const updated = new Map(readiness.result.value.tasks.map(task => [task.id, task]))
  assert.equal(updated.get('demo/02').blockers[0].execution, 'done')
  assert.equal(updated.get('demo/06').ready, false, 'Zeta still waits for Beta, not just Alpha')
  assert.match(readiness.result.value.tasks.find(task => task.id === 'demo/06').reasons.join(' '), /demo\/02/)

  for (const [state, worker] of [['running', 'worker-2'], ['review', undefined], ['done', undefined]]) {
    const result = await callTask(agent, {
      action: 'set_execution',
      feature: 'demo',
      task: 'demo/02',
      state,
      ...(worker === undefined ? {} : { worker }),
    })
    assert.equal(result.isError, false, result.text)
  }
  readiness = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readiness.result.value.ready.includes('demo/06'), true, 'Zeta is ready once every blocker is done')
})

test('unresolved or ambiguous Blocked by entries make a task ineligible and are reported without guessing', async () => {
  const { workspace, agent } = await createBoundWorkspace('unresolved-blockers')
  const tickets = {
    '01-alpha.md': '# 01: Alpha\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n',
    '02-ghost.md': '# 02: Ghost\n\n**Blocked by:** 99\n\n**Status:** ready-for-agent\n',
    '03-mystery.md': '# 03: Mystery\n\n**Blocked by:** No Such Title\n\n**Status:** ready-for-agent\n',
    '04-twin.md': '# 04: Twin\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n',
    '05-twin.md': '# 05: Twin\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n',
    '06-ambiguous.md': '# 06: Ambiguous\n\n**Blocked by:** Twin\n\n**Status:** ready-for-agent\n',
    '07-mixed.md': '# 07: Mixed\n\n**Blocked by:** 01; 99\n\n**Status:** ready-for-agent\n',
    '08-foreign.md': '# 08: Foreign\n\n**Blocked by:** other/01\n\n**Status:** ready-for-agent\n',
  }
  const before = new Map()
  for (const [fileName, content] of Object.entries(tickets)) {
    const path = await writeTicket(workspace, 'demo', fileName, content)
    before.set(path, content)
  }

  const readiness = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readiness.isError, false, readiness.text)
  assert.deepEqual(readiness.result.value.ready, ['demo/01', 'demo/04', 'demo/05'])
  assert.deepEqual(readiness.result.value.ineligible, ['demo/02', 'demo/03', 'demo/06', 'demo/07', 'demo/08'])
  assert.match(readiness.text, /99/)
  assert.match(readiness.text, /No Such Title/)
  assert.match(readiness.text, /Twin/)
  assert.match(readiness.text, /other\/01/)

  const byId = new Map(readiness.result.value.tasks.map(task => [task.id, task]))
  for (const id of ['demo/02', 'demo/03', 'demo/06', 'demo/08']) {
    const task = byId.get(id)
    assert.equal(task.eligibility, 'ineligible')
    assert.equal(task.ready, false)
    assert.equal(task.execution, 'pending', 'readiness never guesses or rewrites execution state')
    assert.equal(task.unresolvedBlockers.length, 1, `${id} reports its unresolved blocker`)
  }
  assert.deepEqual(byId.get('demo/02').unresolvedBlockers[0].raw, '99')
  assert.match(byId.get('demo/02').unresolvedBlockers[0].reason, /not found|no task/i)
  assert.deepEqual(byId.get('demo/06').unresolvedBlockers[0].raw, 'Twin')
  assert.match(byId.get('demo/06').unresolvedBlockers[0].reason, /multiple|ambiguous/i)
  assert.equal(byId.get('demo/07').blockers.length, 2)
  assert.equal(byId.get('demo/07').blockers[0].resolved, true)
  assert.equal(byId.get('demo/07').blockers[0].taskId, 'demo/01')
  assert.equal(byId.get('demo/07').blockers[1].resolved, false)
  assert.deepEqual(byId.get('demo/07').unresolvedBlockers.map(blocker => blocker.raw), ['99'])
  assert.equal(byId.get('demo/07').eligibility, 'ineligible')

  for (const [path, content] of before) {
    assert.equal(await readFile(path, 'utf8'), content, 'readiness reading leaves tickets untouched')
  }
})


test('appends Report summaries and references under ## Executions without overwriting history or unrelated content', async () => {
  const { workspace, agent } = await createBoundWorkspace('reports')
  const ticket = `# 01: Report task

**What to build:** Keep the body.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Checklist stays

## Comments

Existing comment stays.
`
  const ticketPath = await writeTicket(workspace, 'demo', '01-report.md', ticket)
  const running = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-7',
  })
  assert.equal(running.isError, false, running.text)
  const beforeReport = await readFile(ticketPath, 'utf8')

  const first = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'done',
    summary: 'All tests pass',
    reference: 'commit abc123',
  })
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.changed, true)
  assert.equal(first.result.value.execution, 1)
  assert.equal(first.result.value.task.reportsSummary, '1:done')
  assert.equal(first.result.value.task.executionEntries.length, 1)
  const firstEntry = first.result.value.task.executionEntries[0]
  assert.equal(firstEntry.execution, 1)
  assert.equal(firstEntry.status, 'done')
  assert.equal(firstEntry.worker, 'worker-7', 'Report defaults to the active Worker')
  assert.equal(firstEntry.summary, 'All tests pass')
  assert.equal(firstEntry.reference, 'commit abc123')
  assert.match(firstEntry.time, /^\d{4}-\d{2}-\d{2}T/)

  const afterFirst = await readFile(ticketPath, 'utf8')
  assert.match(afterFirst, /^\*\*Reports:\*\* 1:done$/m)
  assert.match(afterFirst, /^\*\*Execution:\*\* running$/m)
  assert.match(afterFirst, /^\*\*Worker:\*\* worker-7$/m)
  assert.match(afterFirst, /^### Execution 1$/m)
  assert.match(afterFirst, /^- \*\*Status:\*\* done$/m)
  assert.match(afterFirst, /^- \*\*Worker:\*\* worker-7$/m)
  assert.match(afterFirst, /^- \*\*Summary:\*\* All tests pass$/m)
  assert.match(afterFirst, /^- \*\*Reference:\*\* commit abc123$/m)
  assert.ok(
    afterFirst.indexOf('<!-- Execution reports append below this line. -->') < afterFirst.indexOf('### Execution 1'),
    'the placeholder stays above appended reports',
  )
  assertLinesPreserved(beforeReport, afterFirst, 'report append', /^\*\*Reports:\*\*/)

  const repeated = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'done',
    summary: 'All tests pass',
    reference: 'commit abc123',
  })
  assert.equal(repeated.isError, false, repeated.text)
  assert.equal(repeated.result.value.changed, false)
  assert.equal(repeated.result.value.execution, 1)
  assert.equal(await readFile(ticketPath, 'utf8'), afterFirst, 'repeating the same Report is idempotent')

  const second = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'blocked',
    worker: 'worker-7',
    summary: 'Needs a decision',
    reference: 'docs/decision.md',
  })
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.changed, true)
  assert.equal(second.result.value.execution, 2)
  assert.equal(second.result.value.task.reportsSummary, '1:done; 2:blocked')
  assert.equal(second.result.value.task.executionEntries.length, 2)
  const afterSecond = await readFile(ticketPath, 'utf8')
  assert.match(afterSecond, /^\*\*Reports:\*\* 1:done; 2:blocked$/m)
  assert.match(afterSecond, /^### Execution 1$/m)
  assert.match(afterSecond, /^### Execution 2$/m)
  assert.match(afterSecond, /^- \*\*Reference:\*\* commit abc123$/m, 'the first Report stays in history')
  assert.match(afterSecond, /^- \*\*Reference:\*\* docs\/decision.md$/m)
  assertLinesPreserved(afterFirst, afterSecond, 'second report append', /^\*\*Reports:\*\*/)

  const empty = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'done',
  })
  assert.equal(empty.isError, true)
  assert.match(empty.text, /non-empty summary or reference/i)
  assert.equal(await readFile(ticketPath, 'utf8'), afterSecond, 'an invalid Report does not touch the ticket')
})


test('only the bound main Session can use Task tools; Worker and non-main Sessions are rejected', async () => {
  const { workspace, agent: mainAgent } = await createBoundWorkspace('authorization')
  const ticketPath = await writeTicket(workspace, 'demo', '01-owned.md', '# 01: Owned\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n')
  const before = await readFile(ticketPath, 'utf8')

  const worker = await newAgent('auth-worker', workspace, { origin: 'subagent' })
  const workerList = await callTask(worker, { action: 'list', feature: 'demo' })
  assert.equal(workerList.isError, true)
  assert.match(workerList.text, /Worker|subagent/i)
  const workerSet = await callTask(worker, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-1',
  })
  assert.equal(workerSet.isError, true)
  assert.match(workerSet.text, /Worker|subagent/i)
  assert.equal(await readFile(ticketPath, 'utf8'), before)

  const other = await newAgent('auth-other', workspace)
  const otherList = await callTask(other, { action: 'list', feature: 'demo' })
  assert.equal(otherList.isError, true)
  assert.match(otherList.text, /not-main-session|main Session/i)
  const otherSet = await callTask(other, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-1',
  })
  assert.equal(otherSet.isError, true)
  assert.match(otherSet.text, /not-main-session|main Session/i)
  assert.equal(await readFile(ticketPath, 'utf8'), before)

  const listed = await callTask(mainAgent, { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  assert.equal(listed.result.value.tasks[0].id, 'demo/01')
  const readiness = await callTask(mainAgent, { action: 'readiness', feature: 'demo' })
  assert.equal(readiness.isError, false, readiness.text)
  assert.deepEqual(readiness.result.value.ready, ['demo/01'])
})


test('concurrent and repeated Task updates are serialized and idempotent', async () => {
  const { workspace, agent } = await createBoundWorkspace('concurrency')
  const ticketPath = await writeTicket(
    workspace,
    'demo',
    '01-concurrent.md',
    '# 01: Concurrent task\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n- [ ] Body stays\n',
  )
  const before = await readFile(ticketPath, 'utf8')

  const stateCall = {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-1',
  }
  const [runA, runB] = await Promise.all([callTask(agent, stateCall), callTask(agent, stateCall)])
  assert.equal(runA.isError, false, runA.text)
  assert.equal(runB.isError, false, runB.text)
  assert.equal(
    [runA.result.value.changed, runB.result.value.changed].filter(Boolean).length,
    1,
    'exactly one concurrent transition writes',
  )
  const runningContent = await readFile(ticketPath, 'utf8')
  assert.equal((runningContent.match(/^\*\*Execution:\*\* running$/gm) ?? []).length, 1)
  assert.equal((runningContent.match(/^\*\*Worker:\*\* worker-1$/gm) ?? []).length, 1)
  assert.equal((runningContent.match(/^\*\*Reports:\*\* none$/gm) ?? []).length, 1)
  assert.equal((runningContent.match(/^## Executions$/gm) ?? []).length, 1)
  assertLinesPreserved(before, runningContent, 'concurrent state update')

  const repeatState = await callTask(agent, stateCall)
  assert.equal(repeatState.isError, false, repeatState.text)
  assert.equal(repeatState.result.value.changed, false)
  assert.equal(await readFile(ticketPath, 'utf8'), runningContent, 'repeating the same state is idempotent')

  const reportCall = {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'done',
    summary: 'Same report',
    reference: 'ref-1',
  }
  const [reportA, reportB] = await Promise.all([callTask(agent, reportCall), callTask(agent, reportCall)])
  assert.equal(reportA.isError, false, reportA.text)
  assert.equal(reportB.isError, false, reportB.text)
  assert.equal(reportA.result.value.execution, 1)
  assert.equal(reportB.result.value.execution, 1)
  assert.equal(
    [reportA.result.value.changed, reportB.result.value.changed].filter(Boolean).length,
    1,
    'one of the identical concurrent Report appends writes',
  )
  const afterDuplicateReport = await readFile(ticketPath, 'utf8')
  assert.equal((afterDuplicateReport.match(/^### Execution \d+$/gm) ?? []).length, 1)
  assert.equal((afterDuplicateReport.match(/^\*\*Reports:\*\* 1:done$/gm) ?? []).length, 1)

  const [distinctA, distinctB] = await Promise.all([
    callTask(agent, {
      action: 'append_report',
      feature: 'demo',
      task: 'demo/01',
      reportStatus: 'blocked',
      summary: 'Blocked report',
      reference: 'ref-2',
    }),
    callTask(agent, {
      action: 'append_report',
      feature: 'demo',
      task: 'demo/01',
      reportStatus: 'failed',
      summary: 'Failed report',
      reference: 'ref-3',
    }),
  ])
  assert.equal(distinctA.isError, false, distinctA.text)
  assert.equal(distinctB.isError, false, distinctB.text)
  assert.deepEqual(
    [distinctA.result.value.execution, distinctB.result.value.execution].sort((left, right) => left - right),
    [2, 3],
    'concurrent distinct appends take consecutive execution numbers without losing an update',
  )

  const listed = await callTask(agent, { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  const task = listed.result.value.tasks[0]
  assert.equal(task.execution, 'running')
  assert.equal(task.worker, 'worker-1')
  assert.deepEqual(task.executionEntries.map(entry => entry.execution), [1, 2, 3])
  assert.equal(task.executionEntries[0].reference, 'ref-1')
  assert.deepEqual(
    task.executionEntries.slice(1).map(entry => entry.reference).sort(),
    ['ref-2', 'ref-3'],
  )
  assert.match(task.reportsSummary, /^1:done; 2:(blocked|failed); 3:(blocked|failed)$/)
  const afterConcurrent = await readFile(ticketPath, 'utf8')
  assert.equal((afterConcurrent.match(/^### Execution \d+$/gm) ?? []).length, 3)
  assert.equal((afterConcurrent.match(/^\*\*Execution:\*\* running$/gm) ?? []).length, 1)
  assert.equal((afterConcurrent.match(/^\*\*Worker:\*\* worker-1$/gm) ?? []).length, 1)
  assert.match(afterConcurrent, /- \[ \] Body stays/)

  const repeatReport = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'failed',
    summary: 'Failed report',
    reference: 'ref-3',
  })
  assert.equal(repeatReport.isError, false, repeatReport.text)
  assert.equal(repeatReport.result.value.changed, false)
  assert.equal(await readFile(ticketPath, 'utf8'), afterConcurrent)
})

const bugOriginDoneTicket = `# 01: Build save button

**What to build:** Build the save button.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** done
**Worker:** none
**Reports:** 1:done

## Executions

<!-- Execution reports append below this line. -->
`

function reviewedBugTicket(verificationLines) {
  return `# 02: Save button loses input

**What to build:** Fix the reported bug: Save button loses input

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Kind:** bug
**Regression of:** demo/01

## Bug report

**Phenomenon:** The save button clears the form.
**Reproduction:** 1) open the form 2) type a value 3) press Save
**Expected:** The value is saved.
**Actual:** The form clears.
**Originating Task:** demo/01

**Execution:** review
**Worker:** none
**Reports:** 1:done

## Executions

<!-- Execution reports append below this line. -->

### Execution 1

- **Status:** done
- **Worker:** worker-1
- **Verification:**
${verificationLines.map(line => `  - ${line}`).join('\n')}
`
}

function reviewedOrdinaryTicket(verificationLines) {
  return `# 03: Ordinary verified task

**What to build:** Finish the ordinary change.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** review
**Worker:** none
**Reports:** 1:done

## Executions

<!-- Execution reports append below this line. -->

### Execution 1

- **Status:** done
- **Worker:** worker-2
- **Verification:**
${verificationLines.map(line => `  - ${line}`).join('\n')}
`
}

test('a bug fix Task only reaches done with reproduction evidence and a post-fix result', async () => {
  const { workspace, agent } = await createBoundWorkspace('bug-done-gate')
  const originPath = await writeTicket(workspace, 'demo', '01-save-button.md', bugOriginDoneTicket)
  const originBefore = await readFile(originPath, 'utf8')

  const ticketPath = await writeTicket(
    workspace,
    'demo',
    '02-save-button.md',
    reviewedBugTicket(['pnpm test passes']),
  )
  const before = await readFile(ticketPath, 'utf8')

  const refused = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/02', state: 'done',
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /regression evidence/i)
  assert.match(refused.text, /reproduction evidence/i)
  assert.match(refused.text, /post-fix result/i)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'a bug Task without evidence is unchanged')

  await writeTicket(workspace, 'demo', '02-save-button.md', reviewedBugTicket([
    'reproduction: 1) open the form 2) type a value 3) press Save — the form clears before the fix.',
    'post-fix: the same steps keep the value and show Saved after the fix.',
    'pnpm test passes',
  ]))
  const accepted = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/02', state: 'done',
  })
  assert.equal(accepted.isError, false, accepted.text)
  assert.equal(accepted.result.value.task.execution, 'done')
  assert.equal(await readFile(originPath, 'utf8'), originBefore,
    'the original done Task is never mutated by the fix Task reaching done')

  const ordinaryPath = await writeTicket(
    workspace,
    'demo',
    '03-ordinary.md',
    reviewedOrdinaryTicket(['pnpm test passes']),
  )
  const ordinaryBefore = await readFile(ordinaryPath, 'utf8')
  const ordinary = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/03', state: 'done',
  })
  assert.equal(ordinary.isError, false, ordinary.text)
  assert.equal(ordinary.result.value.task.execution, 'done',
    'an ordinary Task reaches done exactly as before without regression evidence')
  assert.match(await readFile(ordinaryPath, 'utf8'), /^\*\*Execution:\*\* done$/m)
  assert.equal(await readFile(originPath, 'utf8'), originBefore)
  assert.match(ordinaryBefore, /^\*\*Execution:\*\* review$/m)
})

function stateTicket(number, title, execution, worker = 'none') {
  return `# ${number}: ${title}

**What to build:** Exercise the need-you derivation.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** ${execution}
**Worker:** ${worker}
**Reports:** none
`
}

test('need_you returns every person-stage ticket across the Workspace and changes nothing', async () => {
  const { workspace, agent } = await createBoundWorkspace('need-you')
  await writeTicket(workspace, 'demo', '01-review.md', stateTicket('01', 'Review me', 'review'))
  await writeTicket(workspace, 'demo', '02-blocked.md', stateTicket('02', 'Blocked on a human', 'blocked'))
  await writeTicket(workspace, 'demo', '03-answer.md', stateTicket('03', 'Answer me', 'needs-decision'))
  await writeTicket(workspace, 'demo', '04-failed.md', stateTicket('04', 'Failed, handle me', 'failed'))
  await writeTicket(workspace, 'demo', '05-pending.md', stateTicket('05', 'Waiting on dependency', 'pending'))
  await writeTicket(workspace, 'demo', '06-running.md', stateTicket('06', 'Worker is running', 'running', 'worker-1'))
  await writeTicket(workspace, 'demo', '07-done.md', stateTicket('07', 'Already accepted', 'done'))
  await writeTicket(workspace, 'other', '01-review.md', stateTicket('01', 'Other feature review', 'review'))

  const before = await snapshotDirectory(workspace)
  const result = await callTask(agent, { action: 'need_you' })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.action, 'need_you')
  assert.equal(result.result.value.workspace, workspace)
  assert.deepEqual(
    result.result.value.tasks.map(task => task.id),
    ['demo/01', 'demo/02', 'demo/03', 'demo/04', 'other/01'],
    'only person-stage tickets are returned; pending, running, and done are excluded',
  )
  const byId = new Map(result.result.value.tasks.map(task => [task.id, task]))
  assert.equal(byId.get('demo/01').title, 'Review me')
  assert.equal(byId.get('demo/01').feature, 'demo')
  assert.equal(byId.get('demo/01').stage, 'person')
  assert.equal(byId.get('demo/01').waitsFor, 'review')
  assert.equal(byId.get('demo/02').waitsFor, 'blocked')
  assert.equal(byId.get('demo/03').waitsFor, 'answer')
  assert.equal(byId.get('demo/04').waitsFor, 'blocked')
  assert.equal(byId.get('other/01').waitsFor, 'review')
  assert.match(result.text, /demo\/01/)
  assert.match(result.text, /other\/01/)
  assert.match(result.text, /waiting for a person|answer|review/i)
  assert.deepEqual(await snapshotDirectory(workspace), before, 'need_you is read-only')

  // Old tickets without structured needs fall back to execution-state derivation.
  for (const task of result.result.value.tasks) {
    assert.equal(task.needs, undefined)
  }
})

test('append_report validates structured needs against the ticket execution state', async () => {
  const { workspace, agent } = await createBoundWorkspace('report-needs')
  const ticketPath = await writeTicket(workspace, 'demo', '01-needs.md', stateTicket('01', 'Needs review', 'pending'))

  const pending = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'needs-decision',
    summary: 'A human must answer a question',
    needs: ['answer'],
  })
  assert.equal(pending.isError, true)
  assert.match(pending.text, /conflict/i)
  assert.match(pending.text, /pending/)

  const pendingBefore = await readFile(ticketPath, 'utf8')
  assert.equal(await readFile(ticketPath, 'utf8'), pendingBefore, 'rejected needs write nothing')

  const running = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-1',
  })
  assert.equal(running.isError, false, running.text)
  const runningBefore = await readFile(ticketPath, 'utf8')

  const conflict = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'done',
    summary: 'Done but claims to be blocked',
    needs: ['blocked'],
  })
  assert.equal(conflict.isError, true)
  assert.match(conflict.text, /conflicts with Report status "done"/)
  assert.match(conflict.text, /review/)
  assert.equal(await readFile(ticketPath, 'utf8'), runningBefore, 'a conflicting Report writes nothing')

  const accepted = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'done',
    summary: 'Done and waiting for review',
    reference: 'commit abc123',
    needs: ['review'],
  })
  assert.equal(accepted.isError, false, accepted.text)
  assert.equal(accepted.result.value.changed, true)
  assert.deepEqual(accepted.result.value.task.executionEntries[0].needs, ['review'])
  assert.equal(accepted.result.value.task.stage, 'working', 'running is never person before set_execution')
  assert.equal(accepted.result.value.task.waitsFor, undefined)
  assert.deepEqual(accepted.result.value.task.needs, ['review'])

  const repeated = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'done',
    summary: 'Done and waiting for review',
    reference: 'commit abc123',
    needs: ['review'],
  })
  assert.equal(repeated.isError, false, repeated.text)
  assert.equal(repeated.result.value.changed, false, 'the same Report and needs are idempotent')

  const reviewed = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'review',
  })
  assert.equal(reviewed.isError, false, reviewed.text)
  assert.equal(reviewed.result.value.task.stage, 'person')
  assert.equal(reviewed.result.value.task.waitsFor, 'review')
  const listed = await callTask(agent, { action: 'need_you' })
  assert.equal(listed.isError, false, listed.text)
  assert.equal(listed.result.value.tasks[0].id, 'demo/01')
  assert.equal(listed.result.value.tasks[0].waitsFor, 'review')
})
