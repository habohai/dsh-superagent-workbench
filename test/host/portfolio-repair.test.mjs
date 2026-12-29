import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
  createWorkbenchWorkspace,
} from './helpers/workspace-fixture.mjs'
import { emitText } from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const PORTFOLIO_TOOL = 'superagent_portfolio'

let host
let ctx
let LlmAdapter
let controllerSessionId
const handles = []
const disposers = []

function messageText(options) {
  return (options.messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
}

async function newAgent(sessionId, cwd) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

async function createBoundWorkspace(label) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, { title: `${label} workbench` })
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  const { realpath } = await import('node:fs/promises')
  return { base, workspace: await realpath(workspace), agent }
}

async function ensureController() {
  if (controllerSessionId !== undefined) return ctx.agents.get(controllerSessionId)
  const anchorBase = await freshDir('repair-controller-anchor')
  const anchor = await newAgent('repair-controller-anchor-main', anchorBase)
  const first = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(first.ok, true, first.text)
  controllerSessionId = first.value.sessionId
  await waitIdle(ctx.agents.get(controllerSessionId))
  return ctx.agents.get(controllerSessionId)
}

async function readJsonIfExists(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function repairArgs(workspace, overrides = {}) {
  return {
    action: 'requestRepair',
    workspace,
    feature: 'demo',
    task: 'demo/01',
    kind: 'ticket',
    risk: 'routine',
    phenomenon: 'The ticket acceptance contradicts the spec.',
    evidence: '.scratch/demo/issues/01.md line 12',
    suggestion: 'Reconcile the acceptance with the spec before dispatch.',
    ...overrides,
  }
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'session-title') {
        yield* emitText('title')
        return
      }
      if (messageText(options).includes('Superagent Portfolio Controller')) {
        yield* emitText('Portfolio Controller ready.')
        return
      }
      yield* emitText('acknowledged')
    }
  }
  disposers.push(ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter()))
})

after(async () => {
  for (const dispose of disposers.reverse()) {
    try {
      dispose()
    } catch {
      // The Host may already have disposed the registration.
    }
  }
  for (const handle of handles.reverse()) {
    try {
      await handle.dispose()
    } catch {
      // Best-effort teardown of the test Sessions.
    }
  }
  await host.close()
})

test('requestRepair records and dedupes, surfaces a major need_you approval row, and never queues execution', async () => {
  const { workspace } = await createBoundWorkspace('repair')
  await mkdir(join(workspace, '.scratch', 'demo', 'issues'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'demo', 'spec.md'), '# demo spec\n\nBuild the widget.\n', 'utf8')
  const controller = await ensureController()
  const ledgerPath = join(host.home, 'data', 'dsh-superagent-workbench', 'repair-requests.json')

  // A routine request records open and is attributed to the controller Session.
  const first = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, {
    cause: 'definition',
    files: ['.scratch/demo/issues/01.md'],
  }))
  assert.equal(first.isError, false, first.text)
  const firstValue = first.result.value
  assert.equal(firstValue.action, 'requestRepair')
  assert.equal(firstValue.created, true)
  assert.equal(firstValue.approvalRequired, false)
  assert.equal(firstValue.needYou, undefined)
  assert.equal(firstValue.request.workspace, workspace)
  assert.equal(firstValue.request.feature, 'demo')
  assert.equal(firstValue.request.task, 'demo/01')
  assert.equal(firstValue.request.kind, 'ticket')
  assert.equal(firstValue.request.risk, 'routine')
  assert.equal(firstValue.request.status, 'open')
  assert.equal(firstValue.request.requestedBy, controllerSessionId)
  assert.equal(firstValue.request.cause, 'definition')
  assert.deepEqual(firstValue.request.files, ['.scratch/demo/issues/01.md'])

  const ledgerAfterFirst = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.equal(ledgerAfterFirst.version, 1)
  assert.equal(Object.keys(ledgerAfterFirst.requests).length, 1)
  assert.equal(ledgerAfterFirst.requests[firstValue.request.id].status, 'open')
  assert.equal(ledgerAfterFirst.requests[firstValue.request.id].cause, 'definition')
  assert.deepEqual(ledgerAfterFirst.requests[firstValue.request.id].files, ['.scratch/demo/issues/01.md'])

  // The same (workspace, feature, task, kind) refreshes the existing open row.
  const second = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, {
    phenomenon: 'The ticket acceptance still contradicts the spec, now with a second example.',
    evidence: '.scratch/demo/issues/01.md lines 12 and 20',
    suggestion: 'Reconcile both examples with the spec.',
  }))
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.created, false)
  assert.equal(second.result.value.request.id, firstValue.request.id)
  const ledgerAfterSecond = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.equal(Object.keys(ledgerAfterSecond.requests).length, 1, 'a repeat never adds a row')
  assert.equal(
    ledgerAfterSecond.requests[firstValue.request.id].phenomenon,
    'The ticket acceptance still contradicts the spec, now with a second example.',
  )
  assert.equal(
    ledgerAfterSecond.requests[firstValue.request.id].evidence,
    '.scratch/demo/issues/01.md lines 12 and 20',
  )
  assert.equal(
    ledgerAfterSecond.requests[firstValue.request.id].suggestion,
    'Reconcile both examples with the spec.',
  )
  assert.equal(
    ledgerAfterSecond.requests[firstValue.request.id].createdAt,
    second.result.value.request.createdAt,
    'the repeat refreshes createdAt',
  )
  assert.equal(
    ledgerAfterSecond.requests[firstValue.request.id].cause,
    'definition',
    'a refresh that omits cause preserves the stored classification',
  )
  assert.deepEqual(
    ledgerAfterSecond.requests[firstValue.request.id].files,
    ['.scratch/demo/issues/01.md'],
    'a refresh that omits files preserves the stored list',
  )

  // A major request records open and produces a need_you row marked as
  // needing approval. It never enters a run or a grant.
  const major = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, {
    task: 'demo/02',
    kind: 'authorization',
    risk: 'major',
    phenomenon: 'The requested change moves an authorization boundary.',
    evidence: 'spec open decision 3',
    suggestion: 'Ask the human before changing the boundary.',
  }))
  assert.equal(major.isError, false, major.text)
  const majorValue = major.result.value
  assert.equal(majorValue.created, true)
  assert.equal(majorValue.request.status, 'open')
  assert.equal(majorValue.approvalRequired, true)
  assert.ok(majorValue.needYou, 'major returns the derived need_you row')
  assert.equal(majorValue.needYou.workspace, workspace)
  assert.equal(majorValue.needYou.feature, 'demo')
  assert.equal(majorValue.needYou.id, majorValue.request.id)
  assert.equal(majorValue.needYou.execution, 'needs-approval')
  assert.equal(majorValue.needYou.waitsFor, 'human approval')
  assert.equal(majorValue.needYou.risk, 'major')
  assert.equal(majorValue.needYou.approvalRequired, true)
  assert.equal(majorValue.needYou.source, 'repair-request')

  const needYou = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'need_you',
    workspace,
  })
  assert.equal(needYou.isError, false, needYou.text)
  const approvalRows = needYou.result.value.tasks.filter(row => row.source === 'repair-request')
  assert.equal(approvalRows.length, 1, needYou.text)
  assert.equal(approvalRows[0].id, majorValue.request.id)
  assert.equal(approvalRows[0].execution, 'needs-approval')
  assert.equal(approvalRows[0].approvalRequired, true)
  assert.match(needYou.result.value.message, /need human approval/u)
  assert.match(needYou.result.value.message, /not in any execution queue/u)

  const ledgerAfterMajor = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.equal(ledgerAfterMajor.requests[majorValue.request.id].status, 'open', 'need_you is read-only')
  assert.equal(ledgerAfterMajor.requests[majorValue.request.id].human, undefined,
    'a major request without the written block records no human text')

  // A major request may carry the controller's written title + four lines; they
  // are persisted on the row and are the only content of the human notification.
  const humanArgs = {
    task: 'demo/04',
    kind: 'authorization',
    risk: 'major',
    phenomenon: 'The requested change moves an authorization boundary (src/private/scope.ts).',
    evidence: '.scratch/demo/issues/04.md line 12: TypeError: undefined is not a function',
    suggestion: 'Ask the human before changing the boundary.',
    humanTitle: 'Allow the extra write scope',
    humanDecide: 'May this repair touch code outside the ticket write scope?',
    humanWhyNow: 'Without it the rerun is refused again.',
    humanRecommendation: 'Widen this one scope, then let the Domain Lead close it.',
    humanHowToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
  }
  const withHuman = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, humanArgs))
  assert.equal(withHuman.isError, false, withHuman.text)
  const humanValue = withHuman.result.value
  assert.deepEqual(humanValue.request.human, {
    title: 'Allow the extra write scope',
    decide: 'May this repair touch code outside the ticket write scope?',
    whyNow: 'Without it the rerun is refused again.',
    recommendation: 'Widen this one scope, then let the Domain Lead close it.',
    howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    version: 1,
  })
  assert.match(humanValue.message, /written title and four lines/u)
  const ledgerAfterHuman = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.deepEqual(ledgerAfterHuman.requests[humanValue.request.id].human, humanValue.request.human,
    'the written block is persisted on the ledger row')

  // A partial written block is refused readably and never writes a half row.
  const ledgerBeforePartial = Object.keys(JSON.parse(await readFile(ledgerPath, 'utf8')).requests).length
  const partial = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, {
    task: 'demo/05',
    risk: 'major',
    humanTitle: 'Only a title',
  }))
  assert.equal(partial.isError, true, partial.text)
  assert.match(partial.text, /requires humanDecide/u)
  assert.equal(
    Object.keys(JSON.parse(await readFile(ledgerPath, 'utf8')).requests).length,
    ledgerBeforePartial,
    'a refused partial block writes no row',
  )
  const blankLine = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, {
    ...humanArgs,
    task: 'demo/05',
    humanWhyNow: '   ',
  }))
  assert.equal(blankLine.isError, true, blankLine.text)
  assert.match(blankLine.text, /non-empty humanWhyNow/u)

  // No execution queue was touched: no run record and no unexpired grant exists
  // for the feature the major request names.
  const runModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href)
  const runState = await readJsonIfExists(join(host.home, 'data', 'dsh-superagent-workbench', 'runs.json'))
  assert.equal(runState?.runs?.[runModule.workspaceRunStateKey(workspace, 'demo')], undefined)
  const grantState = await readJsonIfExists(
    join(host.home, 'data', 'dsh-superagent-workbench', 'run-grants.json'),
  )
  const matchingGrants = Object.values(grantState?.grants ?? {})
    .filter(grant => grant.workspace === workspace && grant.feature === 'demo')
  assert.deepEqual(matchingGrants, [])

  // Invalid input is refused with a readable reason and writes nothing.
  const ledgerSize = Object.keys(JSON.parse(await readFile(ledgerPath, 'utf8')).requests).length
  const refused = [
    [repairArgs(workspace, { workspace: '/not/a/superagent/workspace' }), /not a Superagent Workspace known to this plugin/u],
    [repairArgs(workspace, { feature: 'missing-feature' }), /Unknown feature "missing-feature"/u],
    [repairArgs(workspace, { risk: 'critical' }), /Unknown repair-request risk "critical"/u],
    [repairArgs(workspace, { kind: 'nonsense' }), /Unknown repair-request kind "nonsense"/u],
    [repairArgs(workspace, { phenomenon: '   ' }), /non-empty phenomenon/u],
    [repairArgs(workspace, { cause: 'hardware' }), /Unknown cause "hardware"/u],
  ]
  for (const [args, reason] of refused) {
    const result = await callTool(ctx, controller, PORTFOLIO_TOOL, args)
    assert.equal(result.isError, true, `expected a refusal for ${JSON.stringify(args)}: ${result.text}`)
    assert.match(result.text, reason)
  }
  assert.equal(
    Object.keys(JSON.parse(await readFile(ledgerPath, 'utf8')).requests).length,
    ledgerSize,
    'a refused call writes no row',
  )

  // Only the Portfolio Controller may create an open request. The bound
  // Workspace Domain Lead (the Domain Lead) is refused here; settling is
  // the only write it may perform, through the ledger API covered by unit tests.
  const mainAgent = ctx.agents.get('repair-main')
  assert.ok(mainAgent)
  const denied = await callTool(ctx, mainAgent, PORTFOLIO_TOOL, repairArgs(workspace, { task: 'demo/03' }))
  assert.equal(denied.isError, true, denied.text)
  assert.match(denied.text, /Only the Portfolio Controller Session may read or schedule across Workspaces/u)
  assert.equal(
    Object.keys(JSON.parse(await readFile(ledgerPath, 'utf8')).requests).length,
    ledgerSize,
    'a non-controller call writes no row',
  )
})
