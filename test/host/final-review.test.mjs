import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace, runGit } from './helpers/workspace-fixture.mjs'
import { provisionTestOrchestrator, setTestAutoReviewPass } from './helpers/test-orchestrator-grant.mjs'
import {
  emitReport,
  emitText,
  report,
  runPlan,
  scriptedWorker,
  ticketBody,
  waitFor,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'
const RUN_TOOL = 'superagent_run'
const CONTEXT_TOOL = 'superagent_context'
const REVIEW_TOOL = 'superagent_review'
const REVIEW_HEADING = '# Read-only auxiliary review'
const DELIVERY_WAKE_MARKER = 'SUPERAGENT_DELIVERY_SUMMARY'
const DELIVERY_WAKE_FEATURE_PREFIX = 'SUPERAGENT_DELIVERY_SUMMARY_FEATURE '
/** Host service the delivery-summary write re-observes through. */
const NOTIFY_OBSERVER_SERVICE = 'superagentNotifyObserver'

/**
 * Delivery-summary wake messages the Host queued to a Domain Lead Session.
 *
 * The real Host delivers the wake as a Host-authored user message (its source is
 * the plugin's `superagent-delivery-wake`), so the scripted model sees it in the
 * turn's message list. A message stays in the history of every later turn, so
 * count it once by its exact text.
 */
const deliveryWakes = []
const seenDeliveryWakes = new Set()

function noteDeliveryWakes(options) {
  for (const message of options.messages ?? []) {
    if (message.role !== 'user') continue
    const blocks = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content ?? []
    const text = blocks.filter(block => block?.type === 'text').map(block => block.text).join('')
    if (!text.includes(DELIVERY_WAKE_MARKER)) continue
    if (seenDeliveryWakes.has(text)) continue
    seenDeliveryWakes.add(text)
    deliveryWakes.push(text)
  }
}

/** A complete finding-task draft: a review ticket missing any field is refused. */
function findingTask(title, overrides = {}) {
  return {
    title,
    docsDomain: ['runs'],
    writeScope: ['src/header.ts'],
    acceptance: ['The finding is resolved and covered by a test.'],
    ...overrides,
  }
}

/** The retired generic finalisation wording that the closeout must not use. */
const OLD_FINALISATION_WORDING = /OK to finalise|explicit yes|after human approval|explicitly approves|explicitly says they are OK/i

/**
 * Assert one closeout `nextActions` entry states the marked explicit decision
 * question for finalising drafts: the tickets it lists, the two options, the
 * non-consent cases, the draft-only transition's separation from run
 * authorization, and the persistent-decision entry that stays separate.
 */
function assertMarkedFinalisationGuidance(action, ticketIds, label) {
  assert.ok(action.includes('ask_user_question'), `${label}: names the native ask_user_question`)
  assert.ok(action.includes('[DL-DECISION]'), `${label}: names the canonical [DL-DECISION] marker`)
  assert.match(action, /accepted localized marker at the start of the header/, `${label}: accepts a localized marker`)
  for (const id of ticketIds) {
    assert.ok(action.includes(id), `${label}: lists the ticket ${id} to finalise`)
  }
  assert.ok(action.includes('「定稿」'), `${label}: offers the explicit 「定稿」 choice`)
  assert.ok(action.includes('「先放着」'), `${label}: offers the 「先放着」 choice`)
  assert.match(action, /Only after the human explicitly selects or answers 「定稿」/, `${label}: requires an explicit 「定稿」`)
  assert.match(action, /superagent_task action set_execution/, `${label}: names the set_execution transition`)
  assert.match(action, /state pending/, `${label}: moves the listed tickets to pending`)
  assert.match(
    action,
    /choosing 「先放着」, silence, a skip, an unanswered or timed-out question, or time passing is not consent/,
    `${label}: every non-consent case (leave-for-now, silence, skip, timeout, time passing) is named`,
  )
  assert.match(action, /stay draft/, `${label}: the tickets stay draft without an explicit 「定稿」`)
  assert.match(
    action,
    /Finalising only moves draft to pending and is separate from run authorization/,
    `${label}: finalising is only draft -> pending and separate from run authorization`,
  )
  assert.match(
    action,
    /never includes \/workspace-dispatch, a dispatch choice, or an authorization question/,
    `${label}: the finalisation question excludes dispatch and authorization`,
  )
  assert.match(action, /request_human_decision/, `${label}: persistent human decisions still use request_human_decision`)
  assert.match(
    action,
    /existing Feishu authorization\/decision cards/,
    `${label}: persistent human decisions still use the existing cards`,
  )
  assert.match(action, /never through the finalisation question/, `${label}: persistent decisions stay out of the finalisation question`)
  assert.doesNotMatch(action, OLD_FINALISATION_WORDING, `${label}: the retired generic wording is gone`)
}

let host
let ctx
let LlmAdapter
const handles = []
const disposers = []
let counter = 0

before(async () => {
  host = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
`,
  })
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
})

after(async () => {
  for (const dispose of disposers.reverse()) {
    try {
      dispose()
    } catch {
      // The Host may already have disposed the registration.
    }
  }
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

function nextProvider(label) {
  counter += 1
  return `review-${label}-${counter}`
}

function promptText(options) {
  return (options.messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
}

function registerAdapter(provider, handler) {
  const calls = []
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      calls.push(options)
      yield* handler(options)
    }
  }
  const dispose = ctx.llm.registerAdapter([provider], new ScriptedAdapter())
  disposers.push(dispose)
  return calls
}

function providerHandler({ worker = scriptedWorker(), reviewer } = {}) {
  return async function* handler(options) {
    noteDeliveryWakes(options)
    const text = promptText(options)
    if (text.includes(REVIEW_HEADING)) {
      if (reviewer === undefined) throw new Error('the test was not prepared for an auxiliary reviewer turn')
      yield* reviewer(options)
      return
    }
    if (!/# Task Packet \S+ — /u.test(text)) {
      yield* emitText('acknowledged')
      return
    }
    yield* worker(options)
  }
}

async function freshDir(label) {
  return await mkdtemp(join(host.home, `${label}-`))
}

async function newAgent(sessionId, cwd, provider) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider, model: 'fake-model' },
  })
  handles.push(handle)
  return handle.agent
}

async function createBoundWorkspace(label, provider) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const repos = [{
    slot: 'repo-a',
    main: join(base, 'repo-a-main'),
    branch: `feature/${label}`,
  }]
  await createWorkbenchWorkspace(workspace, { title: `${label} workbench`, repos })
  const agent = await newAgent(`${label}-main`, base, provider)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), repos, agent }
}

async function writeTicket(workspace, feature, fileName, content) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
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

async function followupUser(agent, text) {
  agent.followup({
    id: `user-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
}

setTestAutoReviewPass(false)

async function runFeature(agent, feature, numbers) {
  await followupUser(agent, 'run this feature')
  const issued = await provisionTestOrchestrator(agent, feature)
  const started = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature,
    grantId: issued.grantId,
    plan: numbers.map(number => runPlan(feature, number)),
  })
  assert.equal(started.isError, false, started.text)
  assert.equal(started.result.value.status, 'waiting-review', started.result.value.message)
  return started.result.value
}

function reviewRecord(overrides = {}) {
  return {
    action: 'record',
    feature: 'demo',
    reviewer: 'code-review',
    verdict: 'pass',
    summary: 'The completed Tasks match the spec and the repository standards; no findings.',
    findings: [],
    ...overrides,
  }
}

function draftTicket(number, title) {
  return `# ${number}: ${title}

**What to build:** ${title} after the Domain Lead finalises it.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Do the task after the human approves it
`
}

function manualDoneTicket(number, title) {
  return `# ${number}: ${title}

**What to build:** ${title}.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** done
**Worker:** none
**Reports:** none

- [ ] Preserve this checklist item
`
}

test('the overall review is refused until every Task is done and integrated, and it creates no Review Task', async () => {
  const provider = nextProvider('gate')
  registerAdapter(provider, providerHandler({ worker: scriptedWorker() }))
  const { workspace, agent } = await createBoundWorkspace('review-gate', provider)
  await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await writeTicket(workspace, 'demo', '02-build-footer.md', ticketBody('02', 'Build footer'))
  await writeTicket(workspace, 'manual', '01-manual-done.md', manualDoneTicket('01', 'Manual done'))

  assert.ok(
    ctx.tools.getAll().some(entry => entry.name === REVIEW_TOOL),
    'the Host registers the overall review tool',
  )

  const starts = []
  const release = ctx.on('subagent/start', info => { starts.push(info) }, { global: true })
  try {
    const notStarted = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
    assert.equal(notStarted.isError, false, notStarted.text)
    assert.equal(notStarted.result.value.allDone, false)
    assert.equal(notStarted.result.value.reviewable, false)
    assert.deepEqual(
      notStarted.result.value.closeout.completedTasks,
      [],
      'no Task is complete before the run',
    )
    assert.ok(notStarted.result.value.closeout.unresolved.length >= 2)

    const refused = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({ feature: 'demo' }))
    assert.equal(refused.isError, true, 'the review cannot run while Tasks are not done')
    assert.match(refused.text, /done|integrat/i)
    assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'reviews')), false)

    const manual = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'manual' })
    assert.equal(manual.isError, false, manual.text)
    assert.equal(manual.result.value.allDone, false, 'done without an integration record is not integrated')
    assert.equal(manual.result.value.tasks[0].integrated, false)
    const manualRefused = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({ feature: 'manual' }))
    assert.equal(manualRefused.isError, true)
    assert.match(manualRefused.text, /integrat/i)
    assert.equal(await pathExists(join(workspace, '.scratch', 'manual', 'reviews')), false)
    assert.equal(starts.length, 0, 'a refused review starts no subagent')
  } finally {
    release()
  }

  const completed = await runFeature(agent, 'demo', ['01', '02'])
  assert.deepEqual([...completed.completedTaskIds].sort(), ['demo/01', 'demo/02'])
  const ready = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(ready.isError, false, ready.text)
  assert.equal(ready.result.value.allDone, true)
  assert.equal(ready.result.value.reviewable, true)
  assert.equal(ready.result.value.tasks.length, 2)
  assert.ok(ready.result.value.tasks.every(task => task.execution === 'done' && task.integrated === true))
  assert.equal(ready.result.value.closeout.completedTasks.length, 2)

  const issueFilesBefore = await readdir(join(workspace, '.scratch', 'demo', 'issues'))
  const reviewStarts = []
  const releaseReview = ctx.on('subagent/start', info => { reviewStarts.push(info) }, { global: true })
  let recorded
  try {
    recorded = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({ feature: 'demo' }))
  } finally {
    releaseReview()
  }
  assert.equal(recorded.isError, false, recorded.text)
  assert.equal(reviewStarts.length, 0, 'a main-controller review creates no auxiliary subagent or Worker')
  assert.equal(recorded.result.value.alreadyRecorded, false)
  assert.equal(recorded.result.value.changed, true)
  assert.equal(recorded.result.value.review.reviewer, 'code-review')
  assert.equal(recorded.result.value.review.verdict, 'pass')
  assert.deepEqual([...recorded.result.value.review.reviewedTaskIds].sort(), ['demo/01', 'demo/02'])
  assert.equal(recorded.result.value.allDone, true)
  assert.equal(
    await readFile(join(workspace, recorded.result.value.review.file), 'utf8')
      .then(text => text.includes('Verdict:** pass')),
    true,
  )
  assert.deepEqual(
    await readdir(join(workspace, '.scratch', 'demo', 'issues')),
    issueFilesBefore,
    'the overall review is not a Review Task',
  )
  const reference = `review:${recorded.result.value.review.file}`
  const ticketFiles = await Promise.all(issueFilesBefore.map(file => readFile(join(workspace, '.scratch', 'demo', 'issues', file), 'utf8')))
  assert.equal(ticketFiles.join('\n').split(reference).length - 1, 1,
    'the review is referenced once from the last completed Task record')
})

test('an overall review is recorded exactly once and never pushes, merges a trunk branch, or opens a PR', async () => {
  const provider = nextProvider('once')
  registerAdapter(provider, providerHandler({ worker: scriptedWorker() }))
  const { base, workspace, repos, agent } = await createBoundWorkspace('review-once', provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(agent, 'demo', ['01'])

  const requirement = join(workspace, 'repo-a')
  const remote = join(base, 'remote.git')
  await mkdir(remote, { recursive: true })
  runGit(['init', '--bare', '-q'], remote)
  runGit(['remote', 'add', 'origin', remote], requirement)
  const mainHeadBefore = runGit(['rev-parse', 'main'], repos[0].main).trim()
  const requirementHeadBefore = runGit(['rev-parse', 'HEAD'], requirement).trim()

  const first = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord())
  assert.equal(first.isError, false, first.text)
  const value = first.result.value
  assert.equal(value.alreadyRecorded, false)
  assert.equal(value.changed, true)
  assert.equal(value.review.file, '.scratch/demo/reviews/code-review.md')
  assert.equal(value.review.cycle, 1)
  assert.equal(value.review.reviewedTaskIds.length, 1)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'reviews', 'code-review.md')), true)
  const fileAfterFirst = await readFile(join(workspace, value.review.file), 'utf8')
  assert.match(fileAfterFirst, /Reviewer:\*\* code-review/)
  assert.match(fileAfterFirst, /Verdict:\*\* pass/)
  assert.match(fileAfterFirst, /Reviewed Tasks:\*\* demo\/01/)
  assert.match(fileAfterFirst, /Review cycle 1/)
  assert.ok(fileAfterFirst.includes('The completed Tasks match the spec'))

  const ticketAfterFirst = await readFile(ticketPath, 'utf8')
  const reference = `review:${value.review.file}`
  assert.equal(ticketAfterFirst.split(reference).length - 1, 1, 'the review is referenced once')
  assert.match(ticketAfterFirst, /^\*\*Execution:\*\* done$/m)
  assert.match(ticketAfterFirst, /^\*\*Worker:\*\* none$/m)

  const starts = []
  const release = ctx.on('subagent/start', info => { starts.push(info) }, { global: true })
  let second
  try {
    second = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord())
  } finally {
    release()
  }
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.alreadyRecorded, true)
  assert.equal(second.result.value.changed, false)
  assert.equal(second.result.value.review.cycle, 1)
  assert.equal(starts.length, 0, 'idempotent re-entry spawns no reviewer')
  assert.equal(await readFile(join(workspace, value.review.file), 'utf8'), fileAfterFirst,
    'idempotent re-entry does not duplicate the review file')
  assert.equal(await readFile(ticketPath, 'utf8'), ticketAfterFirst,
    'idempotent re-entry does not duplicate the ticket reference')

  const conflict = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({ summary: 'A different review summary.' }))
  assert.equal(conflict.isError, true, 'a second different review over the same completed Task set is refused')
  assert.equal(await readFile(join(workspace, value.review.file), 'utf8'), fileAfterFirst)
  assert.equal(await readFile(ticketPath, 'utf8'), ticketAfterFirst)

  assert.equal(runGit(['rev-parse', 'main'], repos[0].main).trim(), mainHeadBefore,
    'the trunk main branch is not moved')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHeadBefore,
    'recording a review does not create a merge commit')
  assert.equal(runGit(['ls-remote', 'origin'], requirement).trim(), '', 'nothing is pushed')
  assert.equal(await pathExists(join(workspace, 'docs', 'pr')), false, 'no PR artifact is created')
})

test('review findings create new Tasks and a human-readable closeout without touching implementation', async () => {
  const provider = nextProvider('findings')
  registerAdapter(provider, providerHandler({ worker: scriptedWorker() }))
  const { workspace, repos, agent } = await createBoundWorkspace('review-findings', provider)
  await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(agent, 'demo', ['01'])
  const requirement = join(workspace, 'repo-a')
  const headBefore = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const mainBefore = runGit(['rev-parse', 'main'], repos[0].main).trim()

  const invalidPass = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({
    summary: 'Claimed pass with findings.',
    findings: ['A finding cannot be part of a pass.'],
  }))
  assert.equal(invalidPass.isError, true, 'a pass with findings is refused')
  assert.match(invalidPass.text, /pass|finding/i)
  const invalidFindings = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({
    verdict: 'findings',
    summary: 'Findings verdict without findings.',
    findings: [],
  }))
  assert.equal(invalidFindings.isError, true)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'reviews')), false)
  assert.equal((await readdir(join(workspace, '.scratch', 'demo', 'issues'))).length, 1)

  const incompleteFindingTask = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({
    verdict: 'findings',
    summary: 'Findings review with an incomplete finding Task.',
    findings: ['The header validation is missing.'],
    findingTasks: [{ title: 'Validate the header input' }],
  }))
  assert.equal(incompleteFindingTask.isError, true, 'a findingTask missing docsDomain/writeScope/acceptance is refused')
  assert.match(incompleteFindingTask.text, /docsDomain|writeScope|acceptance/)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'reviews')), false,
    'the refused findings review records nothing')
  assert.equal((await readdir(join(workspace, '.scratch', 'demo', 'issues'))).length, 1,
    'the refused findingTask creates no ticket')

  const findings = [
    'The header input validation required by the Task acceptance criteria is missing.',
    'The spec asks for a documented test command that the completed Task did not record.',
  ]
  const findingDrafts = [
    {
      title: 'Validate the header input',
      whatToBuild: 'Add input validation for the header and cover it with tests.',
      docsDomain: ['tasks', 'client'],
      writeScope: ['src/header.ts', 'src/client/run-activity.tsx', 'test/header.test.ts'],
      acceptance: [
        'Invalid header input is rejected with a readable error.',
        'A test covers valid and invalid header input.',
      ],
    },
    {
      title: 'Record the documented test command',
      whatToBuild: 'Document the test command required by the spec acceptance criteria.',
      docsDomain: ['runs'],
      writeScope: ['docs/detail/runs.md', 'docs/detail/runs.en.md'],
      acceptance: ['The documented test command matches the spec acceptance criteria.'],
    },
  ]
  const recorded = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({
    verdict: 'findings',
    summary: 'The implementation is incomplete against two acceptance criteria.',
    findings,
    findingTasks: findingDrafts,
  }))
  assert.equal(recorded.isError, false, recorded.text)
  const value = recorded.result.value
  assert.equal(value.review.verdict, 'findings')
  assert.deepEqual(value.review.findings, findings)
  assert.equal(value.review.findingTaskIds.length, 2)
  assert.deepEqual([...value.createdTaskIds].sort(), ['demo/02', 'demo/03'])
  assert.equal(value.allDone, true, 'the finalised Task set is done; the finding follow-ups are drafts')
  assert.deepEqual([...value.unfinalisedTaskIds].sort(), ['demo/02', 'demo/03'])
  assert.equal(value.reviewStale, false, 'draft follow-ups do not make the recorded review stale')
  assert.equal(value.changed, true)

  const issueFiles = await readdir(join(workspace, '.scratch', 'demo', 'issues'))
  assert.equal(issueFiles.length, 3, 'one new Task ticket per finding task')
  assert.ok(issueFiles.includes('02-validate-the-header-input.md'))
  assert.ok(issueFiles.includes('03-record-the-documented-test-command.md'))
  const firstFindingTicket = await readFile(
    join(workspace, '.scratch', 'demo', 'issues', '02-validate-the-header-input.md'),
    'utf8',
  )
  assert.match(firstFindingTicket, /^\*\*Docs domain:\*\* tasks, client$/m,
    'the review-generated ticket carries its Docs domain line')
  assert.match(
    firstFindingTicket,
    /^\*\*写范围：\*\* `src\/header\.ts`、`src\/client\/run-activity\.tsx`、`test\/header\.test\.ts`$/m,
    'the review-generated ticket carries its write scope paths',
  )
  assert.match(firstFindingTicket, /^## 验收$/m, 'the review-generated ticket carries its acceptance section')
  for (const criterion of findingDrafts[0].acceptance) {
    assert.ok(firstFindingTicket.includes(`- [ ] ${criterion}`), `the acceptance item is written: ${criterion}`)
  }
  const secondFindingTicket = await readFile(
    join(workspace, '.scratch', 'demo', 'issues', '03-record-the-documented-test-command.md'),
    'utf8',
  )
  assert.match(secondFindingTicket, /^\*\*Docs domain:\*\* runs$/m)
  assert.match(secondFindingTicket, /^\*\*写范围：\*\* `docs\/detail\/runs\.md`、`docs\/detail\/runs\.en\.md`$/m)
  assert.match(secondFindingTicket, /^## 验收$/m)

  const schedulingWake = await import(pathToFileURL(join(host.workspace, 'lib', 'scheduling-wake.js')).href)
  const derived = schedulingWake.deriveTaskPlanFromTicket({
    feature: 'demo',
    taskId: 'demo/02',
    title: 'Validate the header input',
    content: firstFindingTicket,
    repoSlots: ['repo-a'],
  })
  assert.equal(derived.kind, 'plan', 'the review-generated finding ticket yields a Task Packet')
  assert.deepEqual(
    derived.plan.repos[0]?.writablePaths,
    ['src/client/run-activity.tsx', 'src/header.ts', 'test/header.test.ts'],
    'the Task Packet writablePaths cover every file the ticket mentions',
  )

  const reviewFile = await readFile(join(workspace, value.review.file), 'utf8')
  assert.match(reviewFile, /Verdict:\*\* findings/)
  for (const finding of findings) assert.ok(reviewFile.includes(finding))
  for (const taskId of ['demo/02', 'demo/03']) assert.ok(reviewFile.includes(taskId))

  const listed = await callTool(ctx, agent, TASK_TOOL, { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  const tasks = listed.result.value.tasks
  assert.equal(tasks.length, 3)
  for (const taskId of ['demo/02', 'demo/03']) {
    const task = tasks.find(candidate => candidate.id === taskId)
    assert.ok(task, `${taskId} is a real Task ticket`)
    assert.equal(task.execution, 'draft', 'a finding Task is created as a draft')
    assert.equal(task.ready, false)
    assert.equal(task.triageStatus, 'ready-for-agent')
  }
  const readyFindingTasks = await callTool(ctx, agent, TASK_TOOL, { action: 'readiness', feature: 'demo' })
  assert.deepEqual(readyFindingTasks.result.value.ready, [],
    'draft finding Tasks are not on the ready frontier until the Domain Lead finalises them')

  assert.ok(value.closeout.message.includes('Completed Tasks'))
  assert.ok(value.closeout.message.includes('demo/01'))
  assert.ok(value.closeout.unresolved.some(item => item.includes(findings[0])))
  assert.ok(value.closeout.unresolved.some(item => item.includes(findings[1])))
  assert.ok(value.closeout.nextActions.some(action => /new Task|finding|review/i.test(action)))
  assert.ok(value.closeout.nextActions.some(action => /PR|merge/i.test(action)))
  const finaliseActions = value.closeout.nextActions.filter(action => action.includes('set_execution'))
  assert.equal(finaliseActions.length, 2,
    'both the leftover-draft and the finding-task nextActions tell the Domain Lead how to finalise drafts')
  const draftFinaliseAction = finaliseActions.find(action => action.includes('Finalise the draft Tasks (demo/02, demo/03)'))
  assert.ok(draftFinaliseAction, 'the draft nextAction lists both finding Tasks still draft')
  assertMarkedFinalisationGuidance(draftFinaliseAction, ['demo/02', 'demo/03'], 'finding Tasks listed as drafts')
  const findingFinaliseAction = finaliseActions.find(action => action.includes('The new finding Tasks (demo/02, demo/03)'))
  assert.ok(findingFinaliseAction, 'the finding-task nextAction lists both new finding Tasks')
  assert.match(findingFinaliseAction, /start as drafts and stay draft until the human explicitly selects or answers 「定稿」/,
    'the finding Tasks stay draft until an explicit 「定稿」')
  assertMarkedFinalisationGuidance(findingFinaliseAction, ['demo/02', 'demo/03'], 'review-generated finding Tasks')
  for (const action of value.closeout.nextActions) {
    assert.doesNotMatch(action, OLD_FINALISATION_WORDING, 'no closeout next action uses the retired generic finalisation wording')
  }
  for (const taskId of ['demo/02', 'demo/03']) {
    const stillDraft = tasks.find(candidate => candidate.id === taskId)
    assert.equal(stillDraft?.execution, 'draft', `${taskId} is not finalised by the review or by silence`)
    assert.equal(stillDraft?.ready, false, `${taskId} does not become ready without an explicit 「定稿」`)
  }
  assert.deepEqual(
    value.closeout.excludedDrafts.map(draft => draft.number).sort(),
    ['02', '03'],
    'the closeout explicitly lists both draft follow-ups',
  )
  assert.match(value.closeout.message, /Final PR\/merge remains the human/i)
  assert.match(value.closeout.message, /no PR was created/i)

  const reviewFileBeforeRepeat = reviewFile
  const ticketAfterFirst = await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-build-header.md'), 'utf8')
  const repeat = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({
    verdict: 'findings',
    summary: 'The implementation is incomplete against two acceptance criteria.',
    findings,
    findingTasks: findingDrafts,
  }))
  assert.equal(repeat.isError, false, repeat.text)
  assert.equal(repeat.result.value.alreadyRecorded, true)
  assert.equal(repeat.result.value.changed, false)
  assert.equal((await readdir(join(workspace, '.scratch', 'demo', 'issues'))).length, 3,
    'idempotent re-entry creates no duplicate finding Tasks')
  assert.equal(await readFile(join(workspace, value.review.file), 'utf8'), reviewFileBeforeRepeat)
  assert.equal(await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-build-header.md'), 'utf8'), ticketAfterFirst)

  const secondTask = tasks.find(candidate => candidate.id === 'demo/02')
  const created = await callTool(ctx, agent, TASK_TOOL, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/02',
    repos: ['repo-a'],
  })
  assert.equal(created.isError, false, created.text)
  const secondStem = basename(secondTask.file, '.md')
  const status = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(status.isError, false, status.text)
  assert.equal(status.result.value.allDone, true, 'the finalised Task set did not change')
  assert.equal(status.result.value.reviewStale, false, 'the draft follow-ups are outside the current Task set')
  assert.deepEqual(status.result.value.closeout.preservedWorktrees,
    [`.scratch/demo/worktrees/${secondStem}/repo-a`])
  assert.deepEqual(status.result.value.closeout.preservedBranches, [`task/demo/${secondStem}`])
  assert.ok(status.result.value.closeout.nextActions.some(action => /worktree|branch|preserv/i.test(action)))
  assert.match(status.result.value.closeout.message, /Preserved worktrees/)

  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), headBefore,
    'recording a review does not modify the requirement branch')
  assert.equal(runGit(['rev-parse', 'main'], repos[0].main).trim(), mainBefore,
    'recording a review does not merge the trunk branch')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '',
    'the Workspace remains clean after the review and finding Tasks')

  for (const taskId of ['demo/02', 'demo/03']) {
    const finalised = await callTool(ctx, agent, TASK_TOOL, {
      action: 'set_execution',
      feature: 'demo',
      task: taskId,
      state: 'pending',
    })
    assert.equal(finalised.isError, false, finalised.text)
    assert.equal(finalised.result.value.task.execution, 'pending')
    assert.equal(finalised.result.value.task.ready, true,
      `${taskId} is ready only after the Domain Lead calls set_execution pending`)
  }
  const readyAfterFinalise = await callTool(ctx, agent, TASK_TOOL, { action: 'readiness', feature: 'demo' })
  assert.equal(readyAfterFinalise.isError, false, readyAfterFinalise.text)
  for (const taskId of ['demo/02', 'demo/03']) {
    assert.ok(readyAfterFinalise.result.value.ready.includes(taskId),
      `${taskId} enters the dispatchable frontier after finalisation`)
  }
})

test('a new Task reopens the review and the next completed Task set gets its own cycle appended', async () => {
  const provider = nextProvider('reopen')
  registerAdapter(provider, providerHandler({ worker: scriptedWorker() }))
  const { workspace, agent } = await createBoundWorkspace('review-reopen', provider)
  const firstTicket = await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(agent, 'demo', ['01'])

  const first = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord())
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.review.cycle, 1)
  const reviewFile = first.result.value.review.file
  const fileAfterFirst = await readFile(join(workspace, reviewFile), 'utf8')
  const firstTicketAfterReview = await readFile(firstTicket, 'utf8')

  const secondTicket = await writeTicket(workspace, 'demo', '02-follow-up.md', ticketBody('02', 'Follow up'))
  const reopened = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(reopened.isError, false, reopened.text)
  assert.equal(reopened.result.value.allDone, false, 'a new Task means the feature is not all done')
  assert.equal(reopened.result.value.reviewable, false)
  assert.equal(reopened.result.value.reviewStale, true)
  assert.ok(reopened.result.value.review, 'the earlier review record stays traceable')
  assert.ok(reopened.result.value.closeout.unresolved.some(item => item.includes('demo/02')))

  const refused = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord())
  assert.equal(refused.isError, true, 'no review is recorded while the new Task is unfinished')
  assert.equal(await readFile(join(workspace, reviewFile), 'utf8'), fileAfterFirst)
  assert.equal(await readFile(firstTicket, 'utf8'), firstTicketAfterReview)

  await runFeature(agent, 'demo', ['02'])
  const ready = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(ready.isError, false, ready.text)
  assert.equal(ready.result.value.allDone, true)
  assert.equal(ready.result.value.reviewable, true)
  assert.equal(ready.result.value.reviewStale, true)

  const second = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({
    summary: 'The follow-up Task also matches the spec; the overall review passes.',
  }))
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.alreadyRecorded, false)
  assert.equal(second.result.value.changed, true)
  assert.equal(second.result.value.review.cycle, 2)
  assert.equal(second.result.value.reviewStale, false)
  const fileAfterSecond = await readFile(join(workspace, reviewFile), 'utf8')
  assert.ok(fileAfterSecond.startsWith(fileAfterFirst), 'the earlier review history is preserved')
  assert.match(fileAfterSecond, /Review cycle 2/)
  assert.match(fileAfterSecond, /The follow-up Task also matches the spec/)
  assert.equal(await readdir(join(workspace, '.scratch', 'demo', 'reviews')).then(entries => entries.length), 1,
    'one reviewer keeps one review file')

  const firstAfterSecond = await readFile(firstTicket, 'utf8')
  const secondAfterSecond = await readFile(secondTicket, 'utf8')
  const reference = `review:${reviewFile}`
  assert.equal(firstAfterSecond.split(reference).length - 1, 1, 'the first Task keeps its single reference')
  assert.equal(secondAfterSecond.split(reference).length - 1, 1, 'the new last completed Task carries the new reference')
})

test('a main-session pass review settles a run left in needs-decision and removes its need_you row', async () => {
  const provider = nextProvider('stale-needs-decision')
  registerAdapter(provider, providerHandler({ worker: scriptedWorker() }))
  const { workspace, agent } = await createBoundWorkspace('review-stale-needs-decision', provider)
  await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(agent, 'demo', ['01'])

  const runModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href)
  const runKey = runModule.workspaceRunStateKey(workspace, 'demo')

  // An overall review with findings leaves the run in needs-decision and surfaces
  // the derived run-needs-decision row in need_you.
  const findings = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({
    verdict: 'findings',
    summary: 'The first overall review found one gap.',
    findings: ['The header validation still needs a follow-up Task.'],
    findingTasks: [findingTask('Follow up the header validation')],
  }))
  assert.equal(findings.isError, false, findings.text)
  assert.deepEqual([...findings.result.value.createdTaskIds], ['demo/02'])

  let record = (await new runModule.WorkspaceRunStore().read()).runs[runKey]
  assert.equal(record?.status, 'needs-decision')
  assert.equal(record?.stopReason, 'review-findings')

  const before = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(before.isError, false, before.text)
  const staleRow = before.result.value.tasks.find(task => task.id === 'run-needs-decision:demo')
  assert.ok(staleRow, `need_you derives the needs-decision run row: ${before.text}`)
  assert.equal(staleRow.waitsFor, 'answer')

  // Finalise the finding Task, then finish it without starting another run,
  // so the run record still sits in needs-decision while the ticket set
  // becomes complete again.
  const finalised = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/02',
    state: 'pending',
  })
  assert.equal(finalised.isError, false, finalised.text)
  for (const state of ['running', 'review', 'done']) {
    const moved = await callTool(ctx, agent, TASK_TOOL, {
      action: 'set_execution',
      feature: 'demo',
      task: 'demo/02',
      state,
      ...(state === 'running' ? { worker: 'worker-followup' } : {}),
    })
    assert.equal(moved.isError, false, moved.text)
  }
  const reported = await callTool(ctx, agent, TASK_TOOL, {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/02',
    reportStatus: 'done',
    worker: 'worker-followup',
    summary: 'The follow-up Task is complete.',
    reference: 'integration:demo/02',
  })
  assert.equal(reported.isError, false, reported.text)

  const stillStale = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(stillStale.isError, false, stillStale.text)
  assert.ok(
    stillStale.result.value.tasks.some(task => task.id === 'run-needs-decision:demo'),
    'the run row stays until the overall review pass is recorded',
  )

  const pass = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({
    summary: 'The second overall review covers every current Task and passes.',
  }))
  assert.equal(pass.isError, false, pass.text)
  assert.equal(pass.result.value.review.verdict, 'pass')
  assert.equal(pass.result.value.review.cycle, 2)
  assert.deepEqual(
    [...pass.result.value.review.reviewedTaskIds].sort(),
    ['demo/01', 'demo/02'],
    'the pass review covers every current ticket',
  )

  record = (await new runModule.WorkspaceRunStore().read()).runs[runKey]
  assert.equal(record?.status, 'completed', 'the stale needs-decision run record is advanced')
  assert.equal(record?.stopReason, undefined)
  assert.equal(record?.stopTaskId, undefined)
  assert.equal(record?.stopMessage, undefined)
  assert.equal(record?.stoppedAt, undefined)

  const after = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(after.isError, false, after.text)
  assert.equal(
    after.result.value.tasks.some(task => task.id === 'run-needs-decision:demo'),
    false,
    `need_you no longer derives the settled run row: ${after.text}`,
  )
})

test('a leftover draft ticket does not block the overall review and is listed with its number', async () => {
  const provider = nextProvider('draft-gate')
  registerAdapter(provider, providerHandler({ worker: scriptedWorker() }))
  const { workspace, agent } = await createBoundWorkspace('review-draft-gate', provider)
  await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await writeTicket(workspace, 'demo', '02-draft-follow-up.md', draftTicket('02', 'Draft follow-up'))
  await runFeature(agent, 'demo', ['01'])

  const status = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(status.isError, false, status.text)
  assert.equal(status.result.value.allDone, true, 'the finalised Task set is done and integrated')
  assert.equal(status.result.value.reviewable, true, 'a draft does not block the review')
  assert.deepEqual(status.result.value.unfinishedTaskIds, [], 'a draft is not an unfinished Task')
  assert.deepEqual(status.result.value.unfinalisedTaskIds, ['demo/02'])
  assert.deepEqual(status.result.value.closeout.excludedDrafts.map(draft => draft.number), ['02'])
  assert.equal(status.result.value.tasks.find(task => task.id === 'demo/02')?.finalised, false)
  const leftoverDraftAction = status.result.value.closeout.nextActions
    .find(action => action.includes('Finalise the draft Tasks (demo/02)'))
  assert.ok(leftoverDraftAction, 'the leftover draft is an explicit closeout next action')
  assertMarkedFinalisationGuidance(leftoverDraftAction, ['demo/02'], 'leftover draft closeout')
  for (const action of status.result.value.closeout.nextActions) {
    assert.doesNotMatch(action, OLD_FINALISATION_WORDING, 'no closeout next action uses the retired generic finalisation wording')
  }
  assert.equal(
    status.result.value.tasks.find(task => task.id === 'demo/02')?.execution,
    'draft',
    'a draft left alone by the human stays draft',
  )

  const recorded = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({ feature: 'demo' }))
  assert.equal(recorded.isError, false, recorded.text)
  assert.equal(recorded.result.value.review.verdict, 'pass')
  assert.deepEqual(
    [...recorded.result.value.review.reviewedTaskIds].sort(),
    ['demo/01'],
    'the pass covers only the finalised Task set',
  )
  assert.match(
    recorded.result.value.closeout.message,
    /demo\/02 \(02\) — Draft follow-up: draft; did not take part in this review\./,
    'the closeout lists the excluded draft with its number and a sentence',
  )

  const finalised = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/02',
    state: 'pending',
  })
  assert.equal(finalised.isError, false, finalised.text)

  const reopened = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(reopened.isError, false, reopened.text)
  assert.equal(reopened.result.value.reviewStale, true, 'the finalised ticket rejoins the current Task set')
  assert.equal(reopened.result.value.reviewable, false)
  assert.deepEqual(reopened.result.value.unfinishedTaskIds, ['demo/02'])
  assert.deepEqual(reopened.result.value.unfinalisedTaskIds, [])
  assert.ok(
    reopened.result.value.closeout.nextActions.some(action => /Finish or follow up the unfinished Tasks \(demo\/02\)/.test(action)),
    'the newly finalised Task is the outstanding work again',
  )
})

test('an all-draft feature is refused with a readable no-finalised reason', async () => {
  const provider = nextProvider('all-draft')
  registerAdapter(provider, providerHandler({ worker: scriptedWorker() }))
  const { workspace, agent } = await createBoundWorkspace('review-all-draft', provider)
  await writeTicket(workspace, 'demo', '01-draft-header.md', draftTicket('01', 'Draft header'))
  await writeTicket(workspace, 'demo', '02-draft-footer.md', draftTicket('02', 'Draft footer'))

  const status = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(status.isError, false, status.text)
  assert.equal(status.result.value.allDone, false)
  assert.equal(status.result.value.reviewable, false)
  assert.deepEqual(status.result.value.unfinishedTaskIds, [], 'no Task is reported as unfinished')
  assert.deepEqual([...status.result.value.unfinalisedTaskIds].sort(), ['demo/01', 'demo/02'])
  assert.match(status.result.value.message, /no finalised Task tickets/)
  assert.doesNotMatch(status.result.value.message, /Not done:/)
  const allDraftAction = status.result.value.closeout.nextActions.find(action => action.includes('Finalise at least one draft'))
  assert.ok(allDraftAction, 'the all-draft closeout tells the Domain Lead how to finalise at least one draft')
  assertMarkedFinalisationGuidance(allDraftAction, ['demo/01', 'demo/02'], 'all-draft closeout')
  for (const action of status.result.value.closeout.nextActions) {
    assert.doesNotMatch(action, OLD_FINALISATION_WORDING, 'no all-draft closeout next action uses the retired generic wording')
  }

  const refused = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({ feature: 'demo' }))
  assert.equal(refused.isError, true)
  assert.match(refused.text, /no finalised Task tickets/i)
  assert.doesNotMatch(refused.text, /Not done:/i, 'the reason is unfinalised, not unfinished')
  assertMarkedFinalisationGuidance(refused.text, ['demo/01', 'demo/02'], 'no-finalised-tasks review refusal')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'reviews')), false)
})

test('an auxiliary reviewer is read-only, has no Task ticket, and records the review once', async () => {
  const provider = nextProvider('auxiliary')
  let reviewerGate
  let reviewerStarted
  let reviewerOptions
  let reviewerStreams = 0
  registerAdapter(provider, async function* handler(options) {
    const text = promptText(options)
    if (text.includes(REVIEW_HEADING)) {
      reviewerOptions = options
      reviewerStreams += 1
      reviewerStarted.resolve()
      await reviewerGate.promise
      yield* emitReport({
        verdict: 'pass',
        summary: 'The read-only auxiliary review found no issues.',
        findings: [],
      })
      return
    }
    if (!/# Task Packet \S+ — /u.test(text)) {
      yield* emitText('acknowledged')
      return
    }
    yield* scriptedWorker()(options)
  })
  const { workspace, repos, agent } = await createBoundWorkspace('review-aux', provider)
  await mkdir(join(workspace, '.scratch', 'demo'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'demo', 'spec.md'), '# Spec placeholder\n', 'utf8')
  await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(agent, 'demo', ['01'])
  const requirement = join(workspace, 'repo-a')
  const headBefore = runGit(['rev-parse', 'HEAD'], requirement).trim()

  reviewerGate = (() => {
    let release
    const promise = new Promise(resolve => { release = resolve })
    return { promise, release }
  })()
  reviewerStarted = (() => {
    let resolve
    const promise = new Promise(grant => { resolve = grant })
    return { promise, resolve }
  })()

  const watcher = []
  let reviewerAgent
  const releaseCreated = ctx.on('agent/created', ({ agent: created }) => {
    if (created.session.header.origin === 'subagent') {
      watcher.push(created)
      reviewerAgent = created
    }
    return undefined
  }, { global: true })
  const starts = []
  const releaseStarted = ctx.on('subagent/start', info => { starts.push(info) }, { global: true })

  let pending
  try {
    pending = callTool(ctx, agent, REVIEW_TOOL, {
      action: 'auxiliary',
      feature: 'demo',
      reviewer: 'aux-review',
    })
    await reviewerStarted.promise
    assert.equal(watcher.length, 1, 'the auxiliary reviewer is the only new subagent')
    assert.equal(starts.length, 1)
    assert.equal(starts[0].provider, 'spawn')
    assert.equal(String(starts[0].parentSessionId), String(agent.id))
    const child = watcher[0]
    assert.equal(child.session.header.origin, 'subagent')
    assert.equal(child.session.header.parentSession, agent.id)

    const visible = ctx.tools.getAll(reviewerAgent).map(entry => entry.name)
    for (const allowed of ['read', 'glob', 'grep']) {
      assert.ok(visible.includes(allowed), `read-only reviewer includes ${allowed}: ${visible.join(', ')}`)
    }
    for (const denied of [
      'write', 'edit', 'apply_patch', 'bash', 'subagent', 'skill',
      'superagent_workspace', 'superagent_context', 'superagent_context_brief',
      'superagent_init', 'superagent_task', 'superagent_task_packet', 'superagent_worker',
      'superagent_run', REVIEW_TOOL,
    ]) {
      assert.equal(visible.includes(denied), false, `read-only reviewer excludes ${denied}`)
    }
    assert.ok(promptText(reviewerOptions).includes('.scratch/demo/spec.md'),
      'the auxiliary reviewer is pointed at the spec contract')
    assert.ok(promptText(reviewerOptions).includes('docs/agents/review.md'),
      'the auxiliary reviewer is pointed at the Workspace review convention')

    const ticketPath = join(workspace, '.scratch', 'demo', 'issues', '01-build-header.md')
    const ticketBefore = await readFile(ticketPath, 'utf8')
    const ledgerPath = join(workspace, 'docs', 'notes', 'context.md')
    const ledgerBefore = await readFile(ledgerPath, 'utf8')
    const forbiddenCalls = [
      [REVIEW_TOOL, { action: 'status', feature: 'demo' }],
      [TASK_TOOL, { action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'failed' }],
      [CONTEXT_TOOL, {
        id: 'ctx-review-escape',
        date: '2026-12-15',
        author: 'aux-review',
        origin: 'agent-inferred',
        status: 'pending',
        scope: [{ kind: 'repo', value: 'repo-a' }],
        statement: 'A reviewer cannot write a Context record.',
      }],
    ]
    for (const [tool, args] of forbiddenCalls) {
      const rejected = await callTool(ctx, reviewerAgent, tool, args)
      assert.equal(rejected.isError, true, `${tool} is unavailable to a read-only auxiliary reviewer`)
    }
    const ticketAfterAttempts = await readFile(ticketPath, 'utf8')
    assert.equal(ticketAfterAttempts, ticketBefore, 'the reviewer cannot modify a Task ticket')
    assert.equal(await readFile(ledgerPath, 'utf8'), ledgerBefore,
      'the reviewer cannot modify the Context ledger')
  } finally {
    reviewerGate.release()
  }
  let result
  try {
    result = await pending
  } finally {
    releaseCreated()
    releaseStarted()
  }
  assert.equal(result.isError, false, result.text)
  const value = result.result.value
  assert.equal(value.outcome, 'recorded')
  assert.equal(value.alreadyRecorded, false)
  assert.equal(value.changed, true)
  assert.equal(value.review.reviewer, 'aux-review')
  assert.equal(value.review.reviewerKind, 'auxiliary-read-only')
  assert.equal(value.review.reviewerSessionId, String(watcher[0].id))
  assert.equal(value.review.verdict, 'pass')
  assert.equal(value.review.file, '.scratch/demo/reviews/aux-review.md')
  const reviewFile = await readFile(join(workspace, value.review.file), 'utf8')
  assert.match(reviewFile, /Reviewer Kind:\*\* auxiliary-read-only/)
  assert.match(reviewFile, /Reviewer Session:\*\*/)
  assert.ok(reviewFile.includes(String(watcher[0].id)))

  const listed = await callTool(ctx, agent, TASK_TOOL, { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  assert.equal(listed.result.value.tasks.length, 1, 'the auxiliary reviewer has no Task ticket')
  const task = listed.result.value.tasks[0]
  assert.equal(task.execution, 'done')
  assert.equal(task.worker, 'none', 'the reviewer never appears as an active Worker')
  assert.equal(
    (await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-build-header.md'), 'utf8'))
      .split(`review:${value.review.file}`).length - 1,
    1,
  )

  const second = await callTool(ctx, agent, REVIEW_TOOL, {
    action: 'auxiliary',
    feature: 'demo',
    reviewer: 'aux-review',
  })
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.alreadyRecorded, true)
  assert.equal(second.result.value.changed, false)
  assert.equal(second.result.value.outcome, 'already-recorded')
  assert.equal(reviewerStreams, 1, 'idempotent auxiliary re-entry does not spawn a second reviewer')
  assert.equal(starts.length, 1)
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), headBefore,
    'the review itself modifies no implementation')
})

test('an auxiliary reviewer findingTasks are stored with Docs domain, write scope and acceptance', async () => {
  const provider = nextProvider('auxiliary-findings')
  registerAdapter(provider, providerHandler({
    worker: scriptedWorker(),
    reviewer: async function* () {
      yield* emitReport({
        verdict: 'findings',
        summary: 'The auxiliary review found one gap.',
        findings: ['The header validation is missing.'],
        findingTasks: [{
          title: 'Validate the header input',
          whatToBuild: 'Add input validation for the header and cover it with tests.',
          docsDomain: ['tasks'],
          writeScope: ['src/header.ts'],
          acceptance: ['Invalid header input is rejected with a readable error.'],
        }],
      })
    },
  }))
  const { workspace, agent } = await createBoundWorkspace('review-aux-findings', provider)
  await mkdir(join(workspace, '.scratch', 'demo'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'demo', 'spec.md'), '# Spec placeholder\n', 'utf8')
  await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(agent, 'demo', ['01'])

  const result = await callTool(ctx, agent, REVIEW_TOOL, {
    action: 'auxiliary',
    feature: 'demo',
    reviewer: 'aux-findings',
  })
  assert.equal(result.isError, false, result.text)
  const value = result.result.value
  assert.equal(value.outcome, 'recorded')
  assert.equal(value.review.verdict, 'findings')
  assert.deepEqual([...value.createdTaskIds], ['demo/02'])
  const ticket = await readFile(
    join(workspace, '.scratch', 'demo', 'issues', '02-validate-the-header-input.md'),
    'utf8',
  )
  assert.match(ticket, /^\*\*Docs domain:\*\* tasks$/m,
    'the auxiliary-route finding ticket carries its Docs domain line')
  assert.match(ticket, /^\*\*写范围：\*\* `src\/header\.ts`$/m,
    'the auxiliary-route finding ticket carries its write scope')
  assert.match(ticket, /^## 验收$/m, 'the auxiliary-route finding ticket carries its acceptance section')
  assert.ok(ticket.includes('- [ ] Invalid header input is rejected with a readable error.'))
})

test('a review can be recorded in the PR review directory when a PR already exists', async () => {
  const provider = nextProvider('pr')
  registerAdapter(provider, providerHandler({ worker: scriptedWorker() }))
  const { workspace, agent } = await createBoundWorkspace('review-pr', provider)
  await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(agent, 'demo', ['01'])

  const recorded = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({
    reviewer: 'pr-review',
    pr: '12',
  }))
  assert.equal(recorded.isError, false, recorded.text)
  assert.equal(recorded.result.value.review.file, 'docs/pr/12/review-pr-review.md')
  assert.equal(await pathExists(join(workspace, 'docs', 'pr', '12', 'review-pr-review.md')), true)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'reviews')), false,
    'a PR review is written to the PR directory instead of the pre-PR location')
  assert.match(
    await readFile(join(workspace, 'docs', 'pr', '12', 'review-pr-review.md'), 'utf8'),
    /Reviewer:\*\* pr-review/,
  )
  assert.equal(
    await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-build-header.md'), 'utf8')
      .then(text => text.includes('review:docs/pr/12/review-pr-review.md')),
    true,
  )
})

test('a pass review converges a stopped verification-failed run, traces it, and clears the closeout Unresolved', async () => {
  const provider = nextProvider('converge-stopped')
  registerAdapter(provider, providerHandler({ worker: scriptedWorker() }))
  const { workspace, agent } = await createBoundWorkspace('review-converge-stopped', provider)
  await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(agent, 'demo', ['01'])

  const runModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href)
  const runKey = runModule.workspaceRunStateKey(workspace, 'demo')
  const runStore = new runModule.WorkspaceRunStore()
  const stopMessage = 'The post-integration verification failed for repository "repo-a": exit code 1.'
  // The historical state this ticket is about: every ticket is done and the
  // feature is ready for its overall review, but the last run stopped on a
  // verification race that a later re-run passed.
  await runStore.run(async (state) => {
    const record = state.runs[runKey]
    assert.ok(record, 'the run recorded its record before the review')
    record.status = 'stopped'
    record.stoppedAt = '2026-01-02T00:00:00.000Z'
    record.stopReason = 'verification-failed'
    record.stopTaskId = 'demo/01'
    record.stopMessage = stopMessage
  })

  const before = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(before.isError, false, before.text)
  assert.ok(
    before.result.value.closeout.unresolved.some(item => /Last run stopped \(verification-failed/u.test(item)),
    `without a recorded pass the closeout still reports the stopped run: ${before.text}`,
  )

  const pass = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({
    summary: 'The single Task matches the spec; the earlier verification race does not affect the result.',
  }))
  assert.equal(pass.isError, false, pass.text)
  assert.equal(pass.result.value.review.verdict, 'pass')
  assert.equal(pass.result.value.review.cycle, 1)

  const record = (await runStore.read()).runs[runKey]
  assert.equal(record?.status, 'completed', 'the stale stopped run record is converged')
  assert.equal(record?.stopReason, undefined)
  assert.equal(record?.stopTaskId, undefined)
  assert.equal(record?.stopMessage, undefined)
  assert.equal(record?.stoppedAt, undefined)
  const convergence = record?.convergence
  assert.ok(convergence, 'convergence leaves a trace on the run record')
  assert.equal(convergence.by, 'review-pass')
  assert.equal(convergence.previousStatus, 'stopped')
  assert.equal(convergence.previousStopReason, 'verification-failed')
  assert.equal(convergence.previousStopTaskId, 'demo/01')
  assert.equal(convergence.previousStopMessage, stopMessage)
  assert.equal(convergence.previousStoppedAt, '2026-01-02T00:00:00.000Z')
  assert.equal(convergence.reviewCycle, 1)
  assert.equal(convergence.reviewFile, pass.result.value.review.file)
  assert.equal(typeof convergence.convergedAt, 'string')
  assert.ok(!Number.isNaN(Date.parse(convergence.convergedAt)), 'the trace carries the convergence time')
  assert.match(convergence.reason, /overall review pass for cycle 1/u)
  assert.match(convergence.reason, /Task ticket Executions/u)

  assert.equal(
    pass.result.value.closeout.unresolved.some(item => /Last run stopped/u.test(item)),
    false,
    `the covered historical failure is no longer Unresolved: ${pass.text}`,
  )
  assert.match(pass.result.value.closeout.message, /converged to completed by the overall review pass in cycle 1/u)
  assert.match(pass.result.value.closeout.message, /previous stopped: verification-failed/u)

  // Reading the closeout again does not redo or re-time the convergence.
  const after = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(after.isError, false, after.text)
  assert.equal(
    after.result.value.closeout.unresolved.some(item => /Last run stopped/u.test(item)),
    false,
  )
  const reread = (await runStore.read()).runs[runKey]
  assert.equal(reread?.convergence?.convergedAt, convergence.convergedAt)
})

test('a findings review never converges a stopped verification-failed run', async () => {
  const provider = nextProvider('findings-stopped')
  registerAdapter(provider, providerHandler({ worker: scriptedWorker() }))
  const { workspace, agent } = await createBoundWorkspace('review-findings-stopped', provider)
  await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(agent, 'demo', ['01'])

  const runModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href)
  const runKey = runModule.workspaceRunStateKey(workspace, 'demo')
  const runStore = new runModule.WorkspaceRunStore()
  const stopMessage = 'The post-integration verification failed for repository "repo-a".'
  await runStore.run(async (state) => {
    const record = state.runs[runKey]
    assert.ok(record)
    record.status = 'stopped'
    record.stoppedAt = '2026-01-02T00:00:00.000Z'
    record.stopReason = 'verification-failed'
    record.stopTaskId = 'demo/01'
    record.stopMessage = stopMessage
  })

  const findings = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord({
    verdict: 'findings',
    summary: 'The overall review still finds a gap.',
    findings: ['The header validation needs a follow-up Task.'],
    findingTasks: [findingTask('Follow up the header validation')],
  }))
  assert.equal(findings.isError, false, findings.text)
  assert.equal(findings.result.value.review.verdict, 'findings')

  const record = (await runStore.read()).runs[runKey]
  assert.equal(record?.status, 'stopped', 'a findings verdict never converges the run')
  assert.equal(record?.stopReason, 'verification-failed')
  assert.equal(record?.stopMessage, stopMessage)
  assert.equal(record?.stoppedAt, '2026-01-02T00:00:00.000Z')
  assert.equal(record?.convergence, undefined)

  // Both the genuinely open review finding and the stopped run stay visible.
  assert.ok(
    findings.result.value.closeout.unresolved.some(item => /Review finding: The header validation/u.test(item)),
    `the real finding is still Unresolved: ${findings.text}`,
  )
  assert.ok(
    findings.result.value.closeout.unresolved.some(item => /Last run stopped \(verification-failed/u.test(item)),
    `the stopped run is not silently hidden: ${findings.text}`,
  )
})

test('a pass review wakes the Workspace Domain Lead once to write the missing delivery summary', async () => {
  const seen = deliveryWakes.length
  const provider = nextProvider('delivery-wake')
  registerAdapter(provider, providerHandler({ worker: scriptedWorker() }))
  const { workspace, agent } = await createBoundWorkspace('review-delivery-wake', provider)

  // A second Workspace with its own bound Domain Lead: it must never receive
  // this feature's delivery request.
  const otherProvider = nextProvider('delivery-wake-other')
  const otherCalls = registerAdapter(otherProvider, providerHandler({ worker: scriptedWorker() }))
  await createBoundWorkspace('review-delivery-wake-other', otherProvider)

  await writeTicket(workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(agent, 'demo', ['01'])

  const recorded = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord())
  assert.equal(recorded.isError, false, recorded.text)
  await waitFor(() => deliveryWakes.length === seen + 1, 'the delivery-summary wake')
  const wake = deliveryWakes[seen]
  assert.equal(wake.split('\n')[0], DELIVERY_WAKE_MARKER)
  assert.match(wake, /superagent_workspace action set-delivery-summary/u)
  assert.match(wake, /feature demo/u)
  const featureLine = wake.split('\n')[1]
  assert.ok(featureLine.startsWith(DELIVERY_WAKE_FEATURE_PREFIX))
  assert.deepEqual(JSON.parse(featureLine.slice(DELIVERY_WAKE_FEATURE_PREFIX.length)), {
    workspace,
    feature: 'demo',
    cycle: 1,
    reviewFile: '.scratch/demo/reviews/code-review.md',
  })
  assert.equal(
    otherCalls.some(options => promptText(options).includes(DELIVERY_WAKE_MARKER)),
    false,
    'the other Workspace Domain Lead never receives this delivery request',
  )

  // A repeated review record is the same feature / review cycle: at most one
  // wake, even though the review write path reaches the wake again.
  const retry = await callTool(ctx, agent, REVIEW_TOOL, reviewRecord())
  assert.equal(retry.isError, false, retry.text)
  assert.equal(retry.result.value.alreadyRecorded, true)
  await agent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(deliveryWakes.length, seen + 1, 'the same review cycle is woken once')

  // The Domain Lead then writes the title and sentence through the existing
  // entry point: the wake is never repeated and the existing delivery
  // observation still runs exactly once for that write.
  const observer = ctx.get(NOTIFY_OBSERVER_SERVICE)
  assert.ok(observer, 'the plugin installs the notification observer')
  const observations = []
  const rawObserve = observer.observe
  observer.observe = function (observedWorkspace, observedFeature) {
    observations.push({ workspace: observedWorkspace, feature: observedFeature })
    return rawObserve.call(this, observedWorkspace, observedFeature)
  }
  try {
    const written = await callTool(ctx, agent, WORKSPACE_TOOL, {
      action: 'set-delivery-summary',
      feature: 'demo',
      title: 'Build header delivered',
      summary: 'The header build is done and integrated.',
    })
    assert.equal(written.isError, false, written.text)
    assert.equal(written.result.value.deliverySummary.title, 'Build header delivered')
    await waitFor(
      () => observations.length === 1,
      'the existing delivery observation after the summary write',
    )
    assert.deepEqual(observations[0], { workspace, feature: 'demo' })
  } finally {
    observer.observe = rawObserve
  }
  await agent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(deliveryWakes.length, seen + 1, 'writing the summary never wakes the Domain Lead again')
})

test('findings and an existing delivery summary never wake the Domain Lead for delivery text', async () => {
  const findingsStart = deliveryWakes.length
  const findingsProvider = nextProvider('delivery-wake-findings')
  registerAdapter(findingsProvider, providerHandler({ worker: scriptedWorker() }))
  const findingsRun = await createBoundWorkspace('review-delivery-wake-findings', findingsProvider)
  await writeTicket(findingsRun.workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(findingsRun.agent, 'demo', ['01'])
  const findings = await callTool(ctx, findingsRun.agent, REVIEW_TOOL, reviewRecord({
    verdict: 'findings',
    summary: 'The overall review recorded one gap.',
    findings: ['The header validation is missing.'],
  }))
  assert.equal(findings.isError, false, findings.text)
  await findingsRun.agent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(deliveryWakes.length, findingsStart, 'a findings verdict asks for no delivery text')

  const summaryStart = deliveryWakes.length
  const summaryProvider = nextProvider('delivery-wake-summary')
  registerAdapter(summaryProvider, providerHandler({ worker: scriptedWorker() }))
  const summaryRun = await createBoundWorkspace('review-delivery-wake-summary', summaryProvider)
  await writeTicket(summaryRun.workspace, 'demo', '01-build-header.md', ticketBody('01', 'Build header'))
  await runFeature(summaryRun.agent, 'demo', ['01'])
  const written = await callTool(ctx, summaryRun.agent, WORKSPACE_TOOL, {
    action: 'set-delivery-summary',
    feature: 'demo',
    title: 'Build header delivered',
    summary: 'The header build is done and integrated.',
  })
  assert.equal(written.isError, false, written.text)
  const recorded = await callTool(ctx, summaryRun.agent, REVIEW_TOOL, reviewRecord())
  assert.equal(recorded.isError, false, recorded.text)
  await summaryRun.agent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(deliveryWakes.length, summaryStart, 'a feature that already has delivery text is never woken')
})
