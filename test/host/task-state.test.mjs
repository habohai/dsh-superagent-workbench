import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, snapshotDirectory } from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'
const REVIEW_TOOL = 'superagent_review'

let host
let ctx
let pluginModule
let adapterDispose
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  // create binds a fresh Domain Lead whose queued handover prompt runs the
  // profile's fake model.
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

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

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
  const initiator = await newAgent(`${label}-main`, base)
  const created = await callTool(ctx, initiator, WORKSPACE_TOOL, {
    action: 'create',
    path: workspace,
    title: `${label} workbench`,
  })
  assert.equal(created.isError, false, created.text)
  // The initiator is not bound: the Host bound a fresh Domain Lead Session,
  // which is the one Task tools must be called from.
  const planningSessionId = created.result.value.workspace.planningSessionId
  assert.ok(planningSessionId)
  assert.notEqual(planningSessionId, `${label}-main`)
  const agent = ctx.agents.get(planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  return { workspace, agent, initiator, planningSessionId }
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

test('old tickets without Execution read as draft; set_execution pending finalises them into the ready frontier', async () => {
  const { workspace, agent } = await createBoundWorkspace('old-ticket')
  const ticketPath = await writeTicket(workspace, 'demo', '01-legacy.md', legacyTicket)
  const before = await readFile(ticketPath, 'utf8')

  const listed = await callTask(agent, { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  const task = listed.result.value.tasks[0]
  assert.equal(task.id, 'demo/01')
  assert.equal(task.title, 'Legacy task')
  assert.equal(task.execution, 'draft')
  assert.equal(task.worker, 'none')
  assert.equal(task.triageStatus, 'ready-for-agent')
  assert.equal(task.ready, false)
  assert.equal(task.eligibility, 'not-pending')
  assert.equal(task.stage, 'idle')
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'reading an old ticket is read-only')

  const readinessBefore = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readinessBefore.isError, false, readinessBefore.text)
  assert.deepEqual(readinessBefore.result.value.ready, [], 'a draft ticket is not on the dispatchable frontier')
  const needYouBefore = await callTask(agent, { action: 'need_you' })
  assert.equal(needYouBefore.isError, false, needYouBefore.text)
  assert.deepEqual(needYouBefore.result.value.tasks, [], 'a draft ticket never produces a need_you row')

  const runningFromDraft = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/01',
    state: 'running',
    worker: 'worker-1',
  })
  assert.equal(runningFromDraft.isError, true)
  assert.match(runningFromDraft.text, /Illegal execution transition[\s\S]*draft -> running/)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'a refused draft -> running transition writes nothing')

  const pending = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'pending',
  })
  assert.equal(pending.isError, false, pending.text)
  assert.equal(pending.result.value.changed, true)
  assert.equal(pending.result.value.task.execution, 'pending')
  assert.equal(pending.result.value.task.ready, true)
  assert.equal(pending.result.value.task.eligibility, 'ready')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* pending$/m)
  const readinessAfter = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.deepEqual(readinessAfter.result.value.ready, ['demo/01'], 'the finalised ticket is on the ready frontier')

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


test('a workspace-to-tickets ticket is draft until set_execution pending makes it ready', async () => {
  const { workspace, agent } = await createBoundWorkspace('to-tickets-workflow')
  const ticket = `# 01: Ship the storefront

**What to build:** Deliver a working storefront slice.

**Docs domain:** tasks

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] A checkable acceptance item
`
  const ticketPath = await writeTicket(workspace, 'demo', '01-ship-the-storefront.md', ticket)
  const before = await readFile(ticketPath, 'utf8')
  assert.equal(before.includes('**Execution:**'), false,
    'the workspace-to-tickets format writes no Execution field, so the new ticket is a draft')

  const created = await callTask(agent, { action: 'list', feature: 'demo' })
  assert.equal(created.isError, false, created.text)
  const task = created.result.value.tasks.find(candidate => candidate.id === 'demo/01')
  assert.ok(task, 'the newly written ticket exists')
  assert.equal(task.execution, 'draft')
  assert.equal(task.ready, false)
  assert.equal(task.eligibility, 'not-pending')
  assert.equal(task.triageStatus, 'ready-for-agent')
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'listing the draft does not rewrite the ticket')

  const readinessBefore = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readinessBefore.isError, false, readinessBefore.text)
  assert.deepEqual(readinessBefore.result.value.ready, [],
    'a draft-only feature has no ready Task for /workspace-dispatch')

  const finalised = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/01',
    state: 'pending',
  })
  assert.equal(finalised.isError, false, finalised.text)
  assert.equal(finalised.result.value.task.execution, 'pending')
  assert.equal(finalised.result.value.task.ready, true)
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* pending$/m)

  const readinessAfter = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readinessAfter.isError, false, readinessAfter.text)
  assert.deepEqual(readinessAfter.result.value.ready, ['demo/01'],
    'set_execution pending finalises the created ticket into the ready frontier')
})

test('enforces legal execution transitions, separates review from done, and keeps the Worker field invariant', async () => {
  const { workspace, agent } = await createBoundWorkspace('transitions')
  const ticket = '# 01: Build widget\n\n**What to build:** Build it.\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n\n- [ ] Build\n'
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

  const second = '# 02: Verify widget\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n'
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
    '01-alpha.md': '# 01: Alpha\n\n**Blocked by:** None (can start immediately)\n\n**Status:** resolved\n**Execution:** pending\n\n',
    '02-beta.md': '# 02: Beta\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '03-gamma.md': '# 03: Gamma\n\n**Blocked by:** demo/01\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '04-delta.md': '# 04: Delta\n\n**Blocked by:** Alpha\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '05-epsilon.md': '# 05: Epsilon\n\n**Blocked by:** 01 Alpha\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '06-zeta.md': '# 06: Zeta\n\n**Blocked by:** 01; 02\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '07-eta.md': '# 07: Eta\n\n**Blocked by:** None\n\n**Status:** wontfix\n**Execution:** pending\n\n',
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
    '01-alpha.md': '# 01: Alpha\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '02-ghost.md': '# 02: Ghost\n\n**Blocked by:** 99\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '03-mystery.md': '# 03: Mystery\n\n**Blocked by:** No Such Title\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '04-twin.md': '# 04: Twin\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '05-twin.md': '# 05: Twin\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '06-ambiguous.md': '# 06: Ambiguous\n\n**Blocked by:** Twin\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '07-mixed.md': '# 07: Mixed\n\n**Blocked by:** 01; 99\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
    '08-foreign.md': '# 08: Foreign\n\n**Blocked by:** other/01\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n',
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

**Execution:** pending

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


test('only the bound Domain Lead can use Task tools; Worker and non-Domain Leads are rejected', async () => {
  const { workspace, agent: mainAgent } = await createBoundWorkspace('authorization')
  const ticketPath = await writeTicket(workspace, 'demo', '01-owned.md', '# 01: Owned\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n')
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
  assert.match(otherList.text, /not-main-session|Domain Lead/i)
  const otherSet = await callTask(other, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-1',
  })
  assert.equal(otherSet.isError, true)
  assert.match(otherSet.text, /not-main-session|Domain Lead/i)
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
    '# 01: Concurrent task\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n\n- [ ] Body stays\n',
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
  assertLinesPreserved(before, runningContent, 'concurrent state update', /^\*\*Execution:\*\*/)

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
    ['demo/02', 'demo/03', 'demo/04'],
    'only blocked, failed, and needs-decision tickets are returned; review, pending, running, and done are excluded',
  )
  const byId = new Map(result.result.value.tasks.map(task => [task.id, task]))
  assert.equal(byId.get('demo/02').waitsFor, 'blocked')
  assert.equal(byId.get('demo/03').waitsFor, 'answer')
  assert.equal(byId.get('demo/04').waitsFor, 'blocked')
  for (const task of result.result.value.tasks) {
    assert.equal(task.rowKind, 'ticket', `${task.id}: superagent_task need_you marks a real ticket row`)
    assert.equal(typeof task.hint, 'string', `${task.id}: superagent_task need_you sends a hint`)
    assert.notEqual(task.hint.trim(), '')
  }
  assert.match(byId.get('demo/02').hint, /resolve|处置/iu)
  assert.equal(byId.has('demo/01'), false, 'review waits for Host auto-integration, not a person')
  assert.equal(byId.has('other/01'), false)
  assert.doesNotMatch(result.text, /demo\/01/)
  assert.doesNotMatch(result.text, /other\/01/)
  assert.match(result.text, /demo\/02/)
  assert.equal(result.result.value.tasks.some(task => task.waitsFor === 'review'), false)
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
  assert.equal(reviewed.result.value.task.stage, 'working')
  assert.equal(reviewed.result.value.task.waitsFor, undefined)
  const listed = await callTask(agent, { action: 'need_you' })
  assert.equal(listed.isError, false, listed.text)
  assert.deepEqual(listed.result.value.tasks, [], 'review is the Host auto-integration state, not a need_you row')
})

const answeredNeedsDecisionTicket = `# 01: Needs a human decision

**What to build:** Finish the widget after the human answers.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** needs-decision
**Worker:** none
**Reports:** 1:needs-decision

## Executions

<!-- Execution reports append below this line. -->

### Execution 1

- **Status:** needs-decision
- **Worker:** worker-7
- **Summary:** Which path should the widget write to?
`

test('a needs-decision Task records the human answer and returns to the ready frontier', async () => {
  const { workspace, agent } = await createBoundWorkspace('needs-decision-exit')
  const ticketPath = await writeTicket(workspace, 'demo', '01-answer.md', answeredNeedsDecisionTicket)
  const before = await readFile(ticketPath, 'utf8')

  const readinessBefore = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readinessBefore.isError, false, readinessBefore.text)
  assert.deepEqual(
    readinessBefore.result.value.ready,
    [],
    'a needs-decision ticket is not on the ready frontier, which is what the controller reports as "no ready Task to schedule"',
  )
  assert.equal(readinessBefore.result.value.tasks[0].eligibility, 'not-pending')
  assert.equal(readinessBefore.result.value.tasks[0].ready, false)

  // The direct state transition stays refused; the refusal must name the exit.
  const direct = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'pending',
  })
  assert.equal(direct.isError, true)
  assert.match(direct.text, /is needs-decision and cannot go straight to pending/)
  assert.match(direct.text, /"answer" action/)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'the refused transition changes nothing')

  // An answer is mandatory: reopening cannot skip the recorded human answer.
  const empty = await callTask(agent, {
    action: 'answer', feature: 'demo', task: 'demo/01', answer: '   ',
  })
  assert.equal(empty.isError, true)
  assert.match(empty.text, /non-empty answer/i)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'an empty answer writes nothing')

  const answered = await callTask(agent, {
    action: 'answer',
    feature: 'demo',
    task: 'demo/01',
    answer: 'Write to .scratch/demo/output.json; keep the existing directory.',
    reference: 'human-answer:2026-12-18',
  })
  assert.equal(answered.isError, false, answered.text)
  assert.equal(answered.result.value.changed, true)
  assert.equal(answered.result.value.execution, 2)
  const task = answered.result.value.task
  assert.equal(task.execution, 'pending')
  assert.equal(task.worker, 'none')
  assert.equal(task.stage, 'idle')
  assert.equal(task.eligibility, 'ready')
  assert.equal(task.ready, true)
  assert.equal(task.reportsSummary, '1:needs-decision; 2:answered')
  assert.equal(task.executionEntries.length, 2)
  assert.equal(task.executionEntries[0].execution, 1)
  assert.equal(task.executionEntries[0].status, 'needs-decision')
  assert.equal(task.executionEntries[0].worker, 'worker-7')
  assert.equal(task.executionEntries[0].summary, 'Which path should the widget write to?')
  assert.equal(task.executionEntries[1].execution, 2)
  assert.equal(task.executionEntries[1].status, 'answered')
  assert.equal(task.executionEntries[1].worker, 'none')
  assert.equal(task.executionEntries[1].summary, 'Write to .scratch/demo/output.json; keep the existing directory.')
  assert.equal(task.executionEntries[1].reference, 'human-answer:2026-12-18')

  const after = await readFile(ticketPath, 'utf8')
  assert.match(after, /^\*\*Execution:\*\* pending$/m)
  assert.match(after, /^\*\*Worker:\*\* none$/m)
  assert.match(after, /^\*\*Reports:\*\* 1:needs-decision; 2:answered$/m)
  assert.match(after, /^### Execution 1$/m)
  assert.match(after, /^### Execution 2$/m)
  assert.match(after, /^- \*\*Status:\*\* answered$/m)
  assert.match(after, /^- \*\*Worker:\*\* none$/m)
  assert.match(after, /^- \*\*Reference:\*\* human-answer:2026-12-18$/m)
  assert.match(after, /^- \*\*Summary:\*\* Write to \.scratch\/demo\/output\.json; keep the existing directory\.$/m)
  assertLinesPreserved(before, after, 'answer append', /^\*\*(Execution|Worker|Reports):\*\*/)

  const readinessAfter = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readinessAfter.isError, false, readinessAfter.text)
  assert.deepEqual(readinessAfter.result.value.ready, ['demo/01'], 'the reopened Task is schedulable again')
  assert.equal(readinessAfter.result.value.tasks[0].eligibility, 'ready')

  // The controller's next step reserves the reopened Task for a Worker.
  const running = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-8',
  })
  assert.equal(running.isError, false, running.text)
  assert.equal(running.result.value.task.execution, 'running')
  const afterRunning = await readFile(ticketPath, 'utf8')
  assert.match(afterRunning, /^### Execution 2$/m, 'the recorded answer stays in history')
  assert.match(afterRunning, /^- \*\*Status:\*\* answered$/m)

  // A second needs-decision round records its answer again even with the very
  // same wording: answers are events, never deduplicated history.
  const secondReport = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'needs-decision',
    summary: 'Still which path?',
    needs: ['answer'],
  })
  assert.equal(secondReport.isError, false, secondReport.text)
  const needsAgain = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'needs-decision',
  })
  assert.equal(needsAgain.isError, false, needsAgain.text)
  const secondAnswer = await callTask(agent, {
    action: 'answer',
    feature: 'demo',
    task: 'demo/01',
    answer: 'Write to .scratch/demo/output.json; keep the existing directory.',
    reference: 'human-answer:2026-12-18',
  })
  assert.equal(secondAnswer.isError, false, secondAnswer.text)
  assert.equal(secondAnswer.result.value.execution, 4)
  assert.equal(secondAnswer.result.value.task.execution, 'pending')
  assert.equal(secondAnswer.result.value.task.executionEntries.length, 4)
  assert.deepEqual(
    secondAnswer.result.value.task.executionEntries.map(entry => entry.status),
    ['needs-decision', 'answered', 'needs-decision', 'answered'],
  )
})

test('answer refuses every state except needs-decision and never reopens a done Task', async () => {
  const { workspace, agent } = await createBoundWorkspace('answer-guard')
  const pendingPath = await writeTicket(
    workspace,
    'demo',
    '01-pending.md',
    stateTicket('01', 'Already pending', 'pending'),
  )
  const pendingBefore = await readFile(pendingPath, 'utf8')
  const pendingAnswer = await callTask(agent, {
    action: 'answer', feature: 'demo', task: 'demo/01', answer: 'Too late to answer',
  })
  assert.equal(pendingAnswer.isError, true)
  assert.match(pendingAnswer.text, /not needs-decision/)
  assert.equal(await readFile(pendingPath, 'utf8'), pendingBefore, 'a pending Task is not changed by answer')

  const donePath = await writeTicket(
    workspace,
    'demo',
    '02-done.md',
    stateTicket('02', 'Already done', 'done'),
  )
  const doneBefore = await readFile(donePath, 'utf8')
  const doneAnswer = await callTask(agent, {
    action: 'answer', feature: 'demo', task: 'demo/02', answer: 'Reopen please',
  })
  assert.equal(doneAnswer.isError, true)
  assert.match(doneAnswer.text, /not needs-decision/)
  assert.equal(await readFile(donePath, 'utf8'), doneBefore, 'done is terminal and answer never reopens it')

  const missingAnswer = await callTask(agent, { action: 'answer', feature: 'demo', task: 'demo/01' })
  assert.equal(missingAnswer.isError, true)
  assert.match(missingAnswer.text, /answer is required/)
})


const blockedResolutionTicket = `# 01: Manually resolved task

**What to build:** Finish the widget after a person resolved the integration conflict.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** blocked
**Worker:** none
**Reports:** 1:done; 2:blocked

## Executions

<!-- Execution reports append below this line. -->

### Execution 1

- **Status:** done
- **Worker:** worker-7
- **Summary:** Implemented the widget.
- **Verification:**
  - pnpm typecheck: pass

### Execution 2

- **Status:** blocked
- **Worker:** none
- **Summary:** Integration stopped for Task demo/01: merge conflict in src/widget.ts
- **Reference:** integration:demo/01
- **Unresolved:**
  - merge conflict in src/widget.ts
`

const blockedBugTicket = `# 01: Blocked bug fix

**What to build:** Fix the widget crash.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Kind:** bug
**Regression of:** 无
**Discovery source:** task-state fixture

**Execution:** blocked
**Worker:** none
**Reports:** none

## Executions

<!-- Execution reports append below this line. -->
`

test('a blocked Task resolved by a person reaches done in one resolve call with real evidence and no fake Worker', async () => {
  const { workspace, agent } = await createBoundWorkspace('blocked-resolution')
  const ticketPath = await writeTicket(workspace, 'demo', '01-blocked.md', blockedResolutionTicket)
  const before = await readFile(ticketPath, 'utf8')

  const readinessBefore = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readinessBefore.isError, false, readinessBefore.text)
  assert.deepEqual(readinessBefore.result.value.ready, [], 'a blocked ticket is not on the ready frontier')

  // Repro step 3: the direct blocked -> done transition is still refused, and
  // the refusal now names the formal human exit.
  const direct = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'done',
  })
  assert.equal(direct.isError, true)
  assert.match(direct.text, /is blocked and cannot go straight to done/)
  assert.match(direct.text, /"resolve" action/)
  assert.match(direct.text, /Allowed from blocked: running/)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'the refused transition changes nothing')

  // A resolution without a note or without evidence must not move the ticket:
  // done can never be reached by an empty resolution.
  const noNote = await callTask(agent, {
    action: 'resolve',
    feature: 'demo',
    task: 'demo/01',
    disposition: 'done',
    evidence: 'merge commit 0123456789abcdef',
  })
  assert.equal(noNote.isError, true)
  assert.match(noNote.text, /non-empty resolution note/i)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'a missing resolution note writes nothing')

  const noEvidence = await callTask(agent, {
    action: 'resolve',
    feature: 'demo',
    task: 'demo/01',
    disposition: 'done',
    resolution: 'Person merged the conflict by hand.',
    evidence: '   ',
  })
  assert.equal(noEvidence.isError, true)
  assert.match(noEvidence.text, /non-empty evidence reference/i)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'missing evidence writes nothing')

  const resolution = 'Person merged the conflict by hand into dev and re-ran verification.'
  const evidence = 'merge commit 0123456789abcdef; pnpm typecheck && pnpm build: pass'
  const resolved = await callTask(agent, {
    action: 'resolve',
    feature: 'demo',
    task: 'demo/01',
    disposition: 'done',
    resolution,
    evidence,
  })
  assert.equal(resolved.isError, false, resolved.text)
  assert.equal(resolved.result.value.changed, true)
  assert.equal(resolved.result.value.execution, 3)
  const task = resolved.result.value.task
  assert.equal(task.execution, 'done')
  assert.equal(task.worker, 'none')
  assert.equal(task.stage, 'ended')
  assert.equal(task.ready, false)
  assert.equal(task.reportsSummary, '1:done; 2:blocked; 3:done')
  assert.equal(task.executionEntries.length, 3)
  assert.deepEqual(
    task.executionEntries.map(entry => entry.status),
    ['done', 'blocked', 'done'],
    'the whole history stays, and the resolution is the only new entry',
  )
  assert.deepEqual(
    task.executionEntries.map(entry => entry.worker),
    ['worker-7', 'none', 'none'],
    'the resolution records no invented Worker',
  )
  assert.equal(task.executionEntries[2].summary, resolution)
  assert.equal(task.executionEntries[2].reference, 'integration:demo/01')
  assert.deepEqual(task.executionEntries[2].verification, [evidence])

  const after = await readFile(ticketPath, 'utf8')
  assert.match(after, /^\*\*Execution:\*\* done$/m)
  assert.match(after, /^\*\*Worker:\*\* none$/m)
  assert.match(after, /^\*\*Reports:\*\* 1:done; 2:blocked; 3:done$/m)
  assert.match(after, /^### Execution 1$/m)
  assert.match(after, /^### Execution 2$/m)
  assert.match(after, /^### Execution 3$/m)
  assert.match(after, /^- \*\*Status:\*\* done$/m)
  assert.match(after, /^- \*\*Reference:\*\* integration:demo\/01$/m)
  assert.match(after, /^- \*\*Verification:\*\*$/m)
  assert.match(after, /^  - merge commit 0123456789abcdef; pnpm typecheck && pnpm build: pass$/m)
  assert.ok(!after.includes('manual-integration'), 'no fabricated Worker identity is recorded')
  assertLinesPreserved(before, after, 'resolve append', /^\*\*(Execution|Worker|Reports):\*\*/)

  // The integration-completeness gate reads the recorded resolution as a real
  // integration record: the feature is all done and integrated for review.
  const reviewStatus = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(reviewStatus.isError, false, reviewStatus.text)
  assert.equal(reviewStatus.result.value.allDone, true)
  assert.equal(reviewStatus.result.value.tasks[0].integrated, true)

  // done stays terminal, and re-resolving cannot append a second record.
  const resolvedAgain = await callTask(agent, {
    action: 'resolve',
    feature: 'demo',
    task: 'demo/01',
    disposition: 'done',
    resolution,
    evidence,
  })
  assert.equal(resolvedAgain.isError, true)
  assert.match(resolvedAgain.text, /is done, not blocked/)
  assert.equal(await readFile(ticketPath, 'utf8'), after, 'done is terminal and a repeat resolve changes nothing')

  const reopen = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-9',
  })
  assert.equal(reopen.isError, true)
  assert.match(reopen.text, /done -> running/)
})

test('the blocked resolution can hand off to needs-decision without weakening the transition table', async () => {
  const { workspace, agent } = await createBoundWorkspace('blocked-resolution-decision')
  const ticketPath = await writeTicket(workspace, 'demo', '01-blocked.md', blockedResolutionTicket)
  const before = await readFile(ticketPath, 'utf8')

  // The transition table is unchanged for every other pair: blocked may still
  // only go to running through set_execution.
  const directDecision = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'needs-decision',
  })
  assert.equal(directDecision.isError, true)
  assert.match(directDecision.text, /is blocked and cannot go straight to needs-decision/)
  assert.match(directDecision.text, /"resolve" action/)
  assert.match(directDecision.text, /Allowed from blocked: running/)
  assert.equal(await readFile(ticketPath, 'utf8'), before)

  const resolution = 'The conflict needs a product decision on the new API shape.'
  const evidence = 'verification log: pnpm typecheck fails with the proposed shape'
  const resolved = await callTask(agent, {
    action: 'resolve',
    feature: 'demo',
    task: 'demo/01',
    disposition: 'needs-decision',
    resolution,
    evidence,
  })
  assert.equal(resolved.isError, false, resolved.text)
  assert.equal(resolved.result.value.changed, true)
  assert.equal(resolved.result.value.execution, 3)
  const task = resolved.result.value.task
  assert.equal(task.execution, 'needs-decision')
  assert.equal(task.worker, 'none')
  assert.equal(task.stage, 'person')
  assert.equal(task.waitsFor, 'answer')
  assert.equal(task.reportsSummary, '1:done; 2:blocked; 3:needs-decision')
  assert.equal(task.executionEntries[2].status, 'needs-decision')
  assert.equal(task.executionEntries[2].worker, 'none')
  assert.equal(task.executionEntries[2].summary, resolution)
  assert.deepEqual(task.executionEntries[2].verification, [evidence])
  const after = await readFile(ticketPath, 'utf8')
  assert.match(after, /^\*\*Execution:\*\* needs-decision$/m)
  assert.match(after, /^\*\*Worker:\*\* none$/m)
  assertLinesPreserved(before, after, 'resolve needs-decision append', /^\*\*(Execution|Worker|Reports):\*\*/)

  // The existing answer exit still owns the needs-decision -> pending hop.
  const answered = await callTask(agent, {
    action: 'answer',
    feature: 'demo',
    task: 'demo/01',
    answer: 'Keep the existing API shape and ship the small fix.',
    reference: 'human-decision:2026-12-18',
  })
  assert.equal(answered.isError, false, answered.text)
  assert.equal(answered.result.value.execution, 4)
  assert.equal(answered.result.value.task.execution, 'pending')
  assert.equal(answered.result.value.task.worker, 'none')
  assert.equal(answered.result.value.task.stage, 'idle')
  assert.equal(answered.result.value.task.executionEntries[2].status, 'needs-decision', 'the resolution entry stays in history')
  assert.equal(answered.result.value.task.executionEntries[3].status, 'answered')

  // A second blocked round with the same resolution wording is a separate
  // human event and is appended again, never deduplicated.
  const runningAgain = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-8',
  })
  assert.equal(runningAgain.isError, false, runningAgain.text)
  const blockedAgain = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'blocked',
  })
  assert.equal(blockedAgain.isError, false, blockedAgain.text)
  const resolvedAgain = await callTask(agent, {
    action: 'resolve',
    feature: 'demo',
    task: 'demo/01',
    disposition: 'needs-decision',
    resolution,
    evidence,
  })
  assert.equal(resolvedAgain.isError, false, resolvedAgain.text)
  assert.equal(resolvedAgain.result.value.execution, 5)
  assert.deepEqual(
    resolvedAgain.result.value.task.executionEntries.map(entry => entry.status),
    ['done', 'blocked', 'needs-decision', 'answered', 'needs-decision'],
    'both resolution rounds stay in history',
  )
})

test('resolve refuses non-blocked Tasks and keeps the bug regression gate', async () => {
  const { workspace, agent } = await createBoundWorkspace('resolve-guard')
  const pendingPath = await writeTicket(workspace, 'demo', '01-pending.md', stateTicket('01', 'Pending', 'pending'))
  const pendingBefore = await readFile(pendingPath, 'utf8')
  const pendingResolve = await callTask(agent, {
    action: 'resolve',
    feature: 'demo',
    task: 'demo/01',
    disposition: 'done',
    resolution: 'Not blocked',
    evidence: 'none',
  })
  assert.equal(pendingResolve.isError, true)
  assert.match(pendingResolve.text, /is pending, not blocked/)
  assert.equal(await readFile(pendingPath, 'utf8'), pendingBefore, 'a pending Task is never resolved')

  const failedPath = await writeTicket(workspace, 'demo', '02-failed.md', stateTicket('02', 'Failed', 'failed'))
  const failedBefore = await readFile(failedPath, 'utf8')
  const failedResolve = await callTask(agent, {
    action: 'resolve',
    feature: 'demo',
    task: 'demo/02',
    disposition: 'done',
    resolution: 'Not blocked',
    evidence: 'none',
  })
  assert.equal(failedResolve.isError, true)
  assert.match(failedResolve.text, /is failed, not blocked/, 'resolve does not widen the failed exit')
  assert.equal(await readFile(failedPath, 'utf8'), failedBefore)

  const donePath = await writeTicket(workspace, 'demo', '03-done.md', stateTicket('03', 'Done', 'done'))
  const doneBefore = await readFile(donePath, 'utf8')
  const doneResolve = await callTask(agent, {
    action: 'resolve',
    feature: 'demo',
    task: 'demo/03',
    disposition: 'done',
    resolution: 'Already done',
    evidence: 'commit abc',
  })
  assert.equal(doneResolve.isError, true)
  assert.match(doneResolve.text, /is done, not blocked/)
  assert.equal(await readFile(donePath, 'utf8'), doneBefore, 'done is terminal and never re-resolved')

  // A bug fix Task still needs a done Worker Report with regression evidence;
  // resolve does not weaken the existing bug gate.
  const bugPath = await writeTicket(workspace, 'demo', '04-bug.md', blockedBugTicket)
  const bugBefore = await readFile(bugPath, 'utf8')
  const bugResolve = await callTask(agent, {
    action: 'resolve',
    feature: 'demo',
    task: 'demo/04',
    disposition: 'done',
    resolution: 'Person merged the bug fix by hand.',
    evidence: 'merge commit fedcba9876543210; pnpm typecheck: pass',
  })
  assert.equal(bugResolve.isError, true)
  assert.match(bugResolve.text, /regression evidence/i)
  assert.equal(await readFile(bugPath, 'utf8'), bugBefore, 'the bug gate refuses before any ticket write')
})

const failedRetryTicket = `# 01: Failed worker startup

**What to build:** Finish the widget after a Worker failed to start.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** failed
**Worker:** none
**Reports:** 1:failed

## Executions

<!-- Execution reports append below this line. -->

### Execution 1

- **Status:** failed
- **Worker:** worker-7
- **Summary:** Worker failed to start: inactive context
- **Reference:** worker-session:worker-7
- **Cause:** environment
- **Files:**
  - src/widget.ts
`

test('a failed Task records a retry reason and evidence, returns to pending and is eligible for scheduling again', async () => {
  const { workspace, agent } = await createBoundWorkspace('failed-retry')
  const ticketPath = await writeTicket(workspace, 'demo', '01-failed.md', failedRetryTicket)
  const before = await readFile(ticketPath, 'utf8')

  const readinessBefore = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readinessBefore.isError, false, readinessBefore.text)
  assert.deepEqual(readinessBefore.result.value.ready, [], 'a failed ticket is not on the ready frontier')
  assert.equal(readinessBefore.result.value.tasks[0].execution, 'failed')
  assert.equal(readinessBefore.result.value.tasks[0].stage, 'person')
  assert.equal(readinessBefore.result.value.tasks[0].waitsFor, 'blocked')

  const needYou = await callTask(agent, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.ok(needYou.result.value.tasks.some(task => task.id === 'demo/01'), 'the failed Task is a need_you row')

  // The direct hop stays refused for failed -> pending, and the refusal names
  // the supported, auditable exit.
  const direct = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'pending',
  })
  assert.equal(direct.isError, true)
  assert.match(direct.text, /is failed and cannot go straight to pending/u)
  assert.match(direct.text, /"retry" action/u)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'the refused transition changes nothing')

  // The reason and the evidence are mandatory: a failed Task cannot silently
  // leave failed, and a refused retry writes nothing.
  const noReason = await callTask(agent, {
    action: 'retry',
    feature: 'demo',
    task: 'demo/01',
    evidence: 'worker launch smoke: pass',
  })
  assert.equal(noReason.isError, true)
  assert.match(noReason.text, /non-empty reason/u)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'a missing reason writes nothing')

  const noEvidence = await callTask(agent, {
    action: 'retry',
    feature: 'demo',
    task: 'demo/01',
    reason: 'Environment recovered: the inactive context is fixed.',
    evidence: '   ',
  })
  assert.equal(noEvidence.isError, true)
  assert.match(noEvidence.text, /non-empty evidence reference/u)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'missing evidence writes nothing')

  const reason = 'Environment recovered: the inactive context is fixed.'
  const evidence = 'pnpm typecheck && pnpm build: pass; worker launch smoke: pass'
  const retried = await callTask(agent, {
    action: 'retry',
    feature: 'demo',
    task: 'demo/01',
    reason,
    evidence,
  })
  assert.equal(retried.isError, false, retried.text)
  assert.equal(retried.result.value.changed, true)
  assert.equal(retried.result.value.execution, 2)
  const task = retried.result.value.task
  assert.equal(task.execution, 'pending')
  assert.equal(task.worker, 'none')
  assert.equal(task.stage, 'idle')
  assert.equal(task.eligibility, 'ready')
  assert.equal(task.ready, true)
  assert.equal(task.reportsSummary, '1:failed; 2:retried')
  assert.equal(task.executionEntries.length, 2)
  assert.deepEqual(
    task.executionEntries.map(entry => entry.status),
    ['failed', 'retried'],
    'the earlier failed Report history stays, and the retry is only appended',
  )
  assert.deepEqual(
    task.executionEntries.map(entry => entry.worker),
    ['worker-7', 'none'],
    'the retry records no invented Worker',
  )
  assert.equal(task.executionEntries[0].summary, 'Worker failed to start: inactive context')
  assert.deepEqual(task.executionEntries[0].files, ['src/widget.ts'])
  assert.equal(task.executionEntries[1].summary, reason)
  assert.equal(task.executionEntries[1].reference, 'retry:demo/01#2')
  assert.deepEqual(task.executionEntries[1].verification, [evidence])

  const after = await readFile(ticketPath, 'utf8')
  assert.match(after, /^\*\*Execution:\*\* pending$/m)
  assert.match(after, /^\*\*Worker:\*\* none$/m)
  assert.match(after, /^\*\*Reports:\*\* 1:failed; 2:retried$/m)
  assert.match(after, /^### Execution 1$/m)
  assert.match(after, /^### Execution 2$/m)
  assert.match(after, /^- \*\*Status:\*\* retried$/m)
  assert.match(after, /^- \*\*Worker:\*\* none$/m)
  assert.match(after, /^- \*\*Reference:\*\* retry:demo\/01#2$/m)
  assert.match(after, /^  - pnpm typecheck && pnpm build: pass; worker launch smoke: pass$/m)
  assert.ok(!after.includes('**Execution:** running'), 'no fake running state is ever written')
  assertLinesPreserved(before, after, 'retry append', /^\*\*(Execution|Worker|Reports):\*\*/)

  const readinessAfter = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readinessAfter.isError, false, readinessAfter.text)
  assert.deepEqual(readinessAfter.result.value.ready, ['demo/01'], 'the retried Task is schedulable again')
  const needYouAfter = await callTask(agent, { action: 'need_you' })
  assert.equal(needYouAfter.isError, false, needYouAfter.text)
  assert.equal(needYouAfter.result.value.tasks.some(row => row.id === 'demo/01'), false)

  // The exit is one-way: the Task is pending now, so a repeat call cannot
  // append a duplicate retry record.
  const again = await callTask(agent, {
    action: 'retry',
    feature: 'demo',
    task: 'demo/01',
    reason,
    evidence,
  })
  assert.equal(again.isError, true)
  assert.match(again.text, /is pending, not failed/u)
  assert.equal(await readFile(ticketPath, 'utf8'), after, 'a repeat call changes nothing')

  // The controller's next step reserves the reopened Task for a real Worker.
  const running = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-8',
  })
  assert.equal(running.isError, false, running.text)
  assert.equal(running.result.value.task.execution, 'running')
  const afterRunning = await readFile(ticketPath, 'utf8')
  assert.match(afterRunning, /^### Execution 2$/m, 'the recorded retry stays in history')
  assert.match(afterRunning, /^- \*\*Status:\*\* retried$/m)
})

const doneIntegratedTicket = `# 01: Build widget

**What to build:** Build the widget.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** done
**Worker:** none
**Reports:** 1:done

## Executions

### Execution 1

- **Status:** done
- **Worker:** none
- **Summary:** Built the widget.
- **Reference:** integration:demo/01
`

async function seedRunAndReview(workspace, options) {
  const runModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href)
  const reviewModule = await import(pathToFileURL(join(host.workspace, 'lib', 'final-review.js')).href)
  const runKey = runModule.workspaceRunStateKey(workspace, 'demo')
  const at = '2026-01-02T00:00:00.000Z'
  await new runModule.WorkspaceRunStore().run(async (state) => {
    state.runs[runKey] = {
      workspace,
      feature: 'demo',
      planningSessionId: 'planning-session',
      owner: 'run-orchestrator',
      status: 'stopped',
      startedAt: at,
      updatedAt: at,
      stoppedAt: at,
      stopReason: options.stopReason,
      stopTaskId: 'demo/01',
      stopMessage: options.stopMessage,
      maxConcurrent: 1,
      tasks: {},
    }
  })
  const reviewKey = reviewModule.finalReviewStateKey(workspace, 'demo')
  await new reviewModule.FinalReviewStore().run(async (state) => {
    state.reviews[reviewKey] = {
      workspace,
      feature: 'demo',
      reviewer: 'code-review',
      reviewerKind: 'main-controller',
      verdict: options.verdict,
      summary: 'The recorded overall review.',
      findings: options.findings ?? [],
      findingTaskIds: [],
      reviewedTaskIds: ['demo/01'],
      cycle: 1,
      recordedAt: at,
      file: '.scratch/demo/reviews/code-review.md',
      referenceTaskId: 'demo/01',
      requestFingerprint: 'seeded-review',
    }
  })
  return { runModule, runKey }
}

test('need_you converges a stale dispatch-failed run covered by a recorded pass and clears its row', async () => {
  const { workspace, agent } = await createBoundWorkspace('need-you-converge')
  await writeTicket(workspace, 'demo', '01-build-widget.md', doneIntegratedTicket)
  const stopMessage = 'The requirement worktree is not clean: README.md has uncommitted modifications.'
  const { runModule, runKey } = await seedRunAndReview(workspace, {
    stopReason: 'dispatch-failed',
    stopMessage,
    verdict: 'pass',
  })
  const stale = (await new runModule.WorkspaceRunStore().read()).runs[runKey]
  assert.equal(stale?.status, 'stopped', 'the seeded record starts as the stale stopped run')
  assert.equal(stale?.convergence, undefined)

  const before = await callTask(agent, { action: 'need_you' })
  assert.equal(before.isError, false, before.text)
  assert.equal(
    before.result.value.tasks.some(task => task.id === 'run-dispatch-failed:demo'),
    false,
    `the covered dispatch failure is converged, not listed: ${before.text}`,
  )

  const record = (await new runModule.WorkspaceRunStore().read()).runs[runKey]
  assert.equal(record?.status, 'completed', 'need_you converged the covered stale record')
  assert.equal(record?.stopReason, undefined)
  assert.equal(record?.stopMessage, undefined)
  assert.equal(record?.convergence?.by, 'review-pass')
  assert.equal(record?.convergence?.previousStopReason, 'dispatch-failed')
  assert.equal(record?.convergence?.previousStopMessage, stopMessage)

  // It stays converged: a later read neither redraws the row nor re-times it.
  const again = await callTask(agent, { action: 'need_you' })
  assert.equal(again.isError, false, again.text)
  assert.equal(again.result.value.tasks.some(task => task.id === 'run-dispatch-failed:demo'), false)
  const reread = (await new runModule.WorkspaceRunStore().read()).runs[runKey]
  assert.equal(reread?.convergence?.convergedAt, record?.convergence?.convergedAt)
})

test('need_you keeps the run row when the recorded review is findings and does not cover it', async () => {
  const { workspace, agent } = await createBoundWorkspace('need-you-findings')
  await writeTicket(workspace, 'demo', '01-build-widget.md', doneIntegratedTicket)
  const stopMessage = 'The requirement worktree is not clean.'
  const { runModule, runKey } = await seedRunAndReview(workspace, {
    stopReason: 'dispatch-failed',
    stopMessage,
    verdict: 'findings',
    findings: ['The widget still needs a test.'],
  })

  const result = await callTask(agent, { action: 'need_you' })
  assert.equal(result.isError, false, result.text)
  const row = result.result.value.tasks.find(task => task.id === 'run-dispatch-failed:demo')
  assert.ok(row, `a findings review never clears the run row: ${result.text}`)
  assert.equal(row.waitsFor, 'blocked')

  const record = (await new runModule.WorkspaceRunStore().read()).runs[runKey]
  assert.equal(record?.status, 'stopped')
  assert.equal(record?.stopReason, 'dispatch-failed')
  assert.equal(record?.stopMessage, stopMessage)
  assert.equal(record?.convergence, undefined)
})
const conflictBlockedTicket = `# 01: Conflict-blocked task

**What to build:** Finish the widget after the merge conflict is resolved.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** blocked
**Worker:** none
**Reports:** 1:done; 2:blocked

## Executions

<!-- Execution reports append below this line. -->

### Execution 1

- **Status:** done
- **Worker:** worker-7
- **Summary:** Implemented the widget.
- **Reference:** worker-session:conflict-worker
- **Verification:**
  - pnpm typecheck: pass

### Execution 2

- **Status:** blocked
- **Worker:** none
- **Summary:** Integration stopped for Task demo/01: merge conflict for repository "repo-a"; the merge was aborted and the requirement worktree is clean
- **Reference:** integration-conflict:demo/01
- **Unresolved:**
  - merge conflict for repository "repo-a"
`

const verificationBlockedTicket = `# 01: Verification-blocked task

**What to build:** Finish the widget after the verification re-run.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** blocked
**Worker:** none
**Reports:** 1:done; 2:blocked

## Executions

<!-- Execution reports append below this line. -->

### Execution 1

- **Status:** done
- **Worker:** worker-7
- **Summary:** Implemented the widget.
- **Reference:** worker-session:verification-worker

### Execution 2

- **Status:** blocked
- **Worker:** none
- **Summary:** Post-integration verification failed for Task verif/01: pnpm test failed
- **Reference:** verification:verif/01
`

test('a conflict-blocked Task is distinguishable in need_you and needs an explicit requeue after the conflict is resolved', async () => {
  const { workspace, agent } = await createBoundWorkspace('conflict-requeue')
  const conflictPath = await writeTicket(workspace, 'demo', '01-conflict.md', conflictBlockedTicket)
  const verificationPath = await writeTicket(workspace, 'verif', '01-verify.md', verificationBlockedTicket)
  for (const feature of ['demo', 'verif']) {
    await writeFile(join(workspace, '.scratch', feature, 'spec.md'), `# ${feature} spec\n`, 'utf8')
  }

  // Both are blocked, but the cause is recorded and distinguishable.
  const readiness = await callTask(agent, { action: 'readiness', feature: 'demo' })
  assert.equal(readiness.isError, false, readiness.text)
  assert.equal(readiness.result.value.tasks[0].execution, 'blocked')
  assert.equal(readiness.result.value.tasks[0].blockedCause, 'integration-conflict')
  assert.deepEqual(readiness.result.value.ready, [], 'a conflict-blocked Task is not on the ready frontier')
  assert.match(readiness.text, /blockedCause=integration-conflict/u, 'the derived readiness copy names the cause')

  const verificationReadiness = await callTask(agent, { action: 'readiness', feature: 'verif' })
  assert.equal(verificationReadiness.isError, false, verificationReadiness.text)
  assert.equal(verificationReadiness.result.value.tasks[0].blockedCause, 'verification-failed')

  // The need_you row carries both the structured cause and the derived copy
  // that says the conflict must be resolved first.
  const needYou = await callTask(agent, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const conflictRow = needYou.result.value.tasks.find(task => task.id === 'demo/01')
  const verificationRow = needYou.result.value.tasks.find(task => task.id === 'verif/01')
  assert.ok(conflictRow, 'the conflict-blocked Task is a need_you row')
  assert.ok(verificationRow, 'the verification-blocked Task is a need_you row')
  assert.equal(conflictRow.waitsFor, 'blocked')
  assert.equal(conflictRow.blockedCause, 'integration-conflict')
  assert.match(conflictRow.hint, /conflict|冲突/iu)
  assert.match(conflictRow.hint, /requeue_integration/u)
  assert.equal(verificationRow.blockedCause, 'verification-failed')
  assert.match(needYou.text, /blockedCause=integration-conflict/u)
  assert.match(needYou.text, /requeue_integration/u)

  // Before any declaration the feature is not a run entry: the panel handoff
  // refuses it with the same "no ready Task" reason the controller sees.
  const refused = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'run-requirement',
    feature: 'demo',
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /has no ready Task/u)
  assert.match(refused.text, /no reviewed Task awaiting integration/u)

  // The old workaround stays refused: blocked -> review is not a set_execution
  // transition, and its refusal names the explicit exit.
  const conflictBefore = await readFile(conflictPath, 'utf8')
  const directReview = await callTask(agent, {
    action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'review',
  })
  assert.equal(directReview.isError, true)
  assert.match(directReview.text, /blocked -> review/u)
  assert.match(directReview.text, /requeue_integration/u)
  assert.equal(await readFile(conflictPath, 'utf8'), conflictBefore, 'the refused transition changes nothing')

  // The declaration is mandatory: neither an empty note nor empty evidence can
  // push the ticket out of blocked.
  const noNote = await callTask(agent, {
    action: 'requeue_integration',
    feature: 'demo',
    task: 'demo/01',
    evidence: 'task branch head 89abcdef',
  })
  assert.equal(noNote.isError, true)
  assert.match(noNote.text, /non-empty resolution note/u)
  assert.equal(await readFile(conflictPath, 'utf8'), conflictBefore, 'a missing note writes nothing')

  const noEvidence = await callTask(agent, {
    action: 'requeue_integration',
    feature: 'demo',
    task: 'demo/01',
    resolution: 'Merged the requirement branch into the task branch.',
    evidence: '   ',
  })
  assert.equal(noEvidence.isError, true)
  assert.match(noEvidence.text, /non-empty evidence reference/u)
  assert.equal(await readFile(conflictPath, 'utf8'), conflictBefore, 'missing evidence writes nothing')

  // The verification-only path is unchanged: its block cannot use this exit.
  const verificationBefore = await readFile(verificationPath, 'utf8')
  const wrongCause = await callTask(agent, {
    action: 'requeue_integration',
    feature: 'verif',
    task: 'verif/01',
    resolution: 'Resolved the conflict.',
    evidence: 'merge commit 0123456',
  })
  assert.equal(wrongCause.isError, true)
  assert.match(wrongCause.text, /failed post-integration verification, not a merge conflict/u)
  assert.match(wrongCause.text, /verification retry/u)
  assert.equal(await readFile(verificationPath, 'utf8'), verificationBefore, 'a verification block is never requeued')

  // The explicit declaration records a readable entry (Worker none, no
  // fabricated running) and returns the Task to awaiting integration.
  const resolution = 'Merged the requirement branch into the task branch and resolved src/widget.ts by hand.'
  const evidence = 'task branch head 89abcdef; pnpm typecheck && pnpm test: pass'
  const requeued = await callTask(agent, {
    action: 'requeue_integration',
    feature: 'demo',
    task: 'demo/01',
    resolution,
    evidence,
  })
  assert.equal(requeued.isError, false, requeued.text)
  assert.equal(requeued.result.value.changed, true)
  assert.equal(requeued.result.value.execution, 3)
  const task = requeued.result.value.task
  assert.equal(task.execution, 'review')
  assert.equal(task.worker, 'none')
  assert.equal(task.stage, 'working', 'review is the Host auto-integration state, not a person row')
  assert.equal(task.blockedCause, undefined, 'review is not a blocked state')
  assert.equal(task.reportsSummary, '1:done; 2:blocked; 3:requeued')
  assert.equal(task.executionEntries.length, 3)
  assert.deepEqual(
    task.executionEntries.map(entry => entry.status),
    ['done', 'blocked', 'requeued'],
    'the history is only appended to',
  )
  assert.deepEqual(
    task.executionEntries.map(entry => entry.worker),
    ['worker-7', 'none', 'none'],
    'the declaration records no invented Worker and no running hop',
  )
  assert.equal(task.executionEntries[2].summary, resolution)
  assert.equal(task.executionEntries[2].reference, 'integration-requeue:demo/01')
  assert.deepEqual(task.executionEntries[2].verification, [evidence])

  const after = await readFile(conflictPath, 'utf8')
  assert.match(after, /^\*\*Execution:\*\* review$/m)
  assert.match(after, /^\*\*Worker:\*\* none$/m)
  assert.match(after, /^\*\*Reports:\*\* 1:done; 2:blocked; 3:requeued$/m)
  assert.match(after, /^### Execution 3$/m)
  assert.match(after, /^- \*\*Status:\*\* requeued$/m)
  assert.match(after, /^- \*\*Reference:\*\* integration-requeue:demo\/01$/m)
  assert.match(after, /^  - task branch head 89abcdef; pnpm typecheck && pnpm test: pass$/m)
  assert.ok(!after.includes('**Execution:** running'), 'no fake running state is ever written')
  assertLinesPreserved(conflictBefore, after, 'requeue append', /^\*\*(Execution|Worker|Reports):\*\*/)

  // It is no longer a person row, and the feature is now a run entry: the
  // same panel handoff that refused before now hands it to the controller.
  const needYouAfter = await callTask(agent, { action: 'need_you' })
  assert.equal(needYouAfter.isError, false, needYouAfter.text)
  assert.equal(needYouAfter.result.value.tasks.some(row => row.id === 'demo/01'), false)
  const handed = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'run-requirement',
    feature: 'demo',
  })
  assert.equal(handed.isError, false, handed.text)
  assert.equal(handed.result.value.status, 'handed-to-controller')

  // The exit is one-way: the Task is no longer blocked, so a second call
  // cannot append a duplicate declaration.
  const again = await callTask(agent, {
    action: 'requeue_integration',
    feature: 'demo',
    task: 'demo/01',
    resolution,
    evidence,
  })
  assert.equal(again.isError, true)
  assert.match(again.text, /is review, not blocked/u)
  assert.equal(await readFile(conflictPath, 'utf8'), after, 'a repeat call changes nothing')
})

test('append_report records cause and files on a failed execution record and rejects an illegal cause', async () => {
  const { workspace, agent } = await createBoundWorkspace('report-cause')
  const ticketPath = await writeTicket(
    workspace,
    'demo',
    '01-cause.md',
    stateTicket('01', 'Record a cause', 'running', 'worker-1'),
  )

  const recorded = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'blocked',
    summary: 'The run hit an untracked file in the requirement worktree.',
    cause: 'environment',
    files: ['src/task-operations.ts', 'test/task-operations.test.ts'],
  })
  assert.equal(recorded.isError, false, recorded.text)
  const entry = recorded.result.value.task.executionEntries.at(-1)
  assert.equal(entry.status, 'blocked')
  assert.equal(entry.cause, 'environment')
  assert.deepEqual(entry.files, ['src/task-operations.ts', 'test/task-operations.test.ts'])
  const content = await readFile(ticketPath, 'utf8')
  assert.match(content, /- \*\*Cause:\*\* environment/u)
  assert.match(content, /- \*\*Files:\*\*/u)
  assert.match(content, /  - src\/task-operations\.ts/u)

  const before = await readFile(ticketPath, 'utf8')
  const refused = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'blocked',
    summary: 'A second attempt.',
    cause: 'hardware',
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /Unknown cause "hardware"/u)
  assert.match(refused.text, /environment, definition, code, race, other, or empty \(unclassified\)/u)
  assert.equal(await readFile(ticketPath, 'utf8'), before, 'a rejected cause writes nothing')

  // An omitted cause is legal and stays unclassified; the entry is not guessed.
  const unclassified = await callTask(agent, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'failed',
    summary: 'The cause was not determined.',
  })
  assert.equal(unclassified.isError, false, unclassified.text)
  assert.equal(unclassified.result.value.task.executionEntries.at(-1).cause, undefined)
})
