import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
    options: [
      { id: 'widen', label: '扩大授权范围', role: 'act', consequence: '允许这次修复改到原边界之外的代码。' },
      { id: 'keep', label: '保持原边界', role: 'decline' },
      { id: 'hold', label: '先放着', role: 'hold', consequence: '这次修复暂不继续。' },
    ],
    recommendedOptionId: 'widen',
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
    options: [
      { id: 'widen', label: '扩大授权范围', role: 'act', consequence: '允许这次修复改到原边界之外的代码。' },
      { id: 'keep', label: '保持原边界', role: 'decline' },
      { id: 'hold', label: '先放着', role: 'hold', consequence: '这次修复暂不继续。' },
    ],
    recommendedOptionId: 'widen',
    version: 1,
  })
  assert.match(humanValue.message, /written title and four lines/u)
  const ledgerAfterHuman = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.deepEqual(ledgerAfterHuman.requests[humanValue.request.id].human, humanValue.request.human,
    'the written block is persisted on the ledger row')

  // Re-sending the same structured choices refreshes the open request without
  // bumping the human version; changing an option label bumps it once and the
  // stored choices survive a fresh read of the ledger.
  const repeatedHuman = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, humanArgs))
  assert.equal(repeatedHuman.isError, false, repeatedHuman.text)
  assert.equal(repeatedHuman.result.value.created, false)
  assert.equal(repeatedHuman.result.value.request.human.version, 1,
    'the same title, lines, options and recommendation are not a new version')
  const relabeledHuman = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, {
    ...humanArgs,
    options: humanArgs.options.map(option => (
      option.id === 'widen' ? { ...option, label: '扩大这张票的写范围' } : option
    )),
  }))
  assert.equal(relabeledHuman.isError, false, relabeledHuman.text)
  assert.equal(relabeledHuman.result.value.request.human.version, 2,
    'a changed option label bumps the human version once')
  assert.equal(relabeledHuman.result.value.request.human.options[0].label, '扩大这张票的写范围')
  assert.equal(relabeledHuman.result.value.request.human.recommendedOptionId, 'widen')
  const ledgerAfterRelabel = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.deepEqual(ledgerAfterRelabel.requests[humanValue.request.id].human, relabeledHuman.result.value.request.human,
    'the changed structured choices are persisted and read back intact')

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

  // Structured choices reuse the shared 07 validation in the real Host: a
  // short list, a dangling recommendation and a routine request with options
  // are refused readably before any ledger row is written.
  const ledgerRowsBeforeInvalidOptions = Object.keys(
    JSON.parse(await readFile(ledgerPath, 'utf8')).requests,
  ).length
  const refusedOptions = [
    [{ ...humanArgs, task: 'demo/05', options: [humanArgs.options[0]] }, /between 2 and 3 options/u],
    [{ ...humanArgs, task: 'demo/05', recommendedOptionId: 'missing' }, /recommended option "missing" is not one of/u],
    [{
      ...humanArgs,
      task: 'demo/05',
      options: [humanArgs.options[0], { ...humanArgs.options[1], role: 'act' }],
    }, /role "act" at most once/u],
    [{ ...humanArgs, task: 'demo/06', risk: 'routine' }, /routine repair request cannot carry structured options/u],
  ]
  for (const [args, reason] of refusedOptions) {
    const refusedOption = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, args))
    assert.equal(refusedOption.isError, true, `expected a refusal for ${JSON.stringify(args.task)}: ${refusedOption.text}`)
    assert.match(refusedOption.text, reason)
  }
  assert.equal(
    Object.keys(JSON.parse(await readFile(ledgerPath, 'utf8')).requests).length,
    ledgerRowsBeforeInvalidOptions,
    'a refused structured selection writes no row',
  )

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

test('need_you and repair_requests only surface open major requests of existing unarchived features', async () => {
  const { workspace } = await createBoundWorkspace('repair-archive-filter')
  const controller = await ensureController()
  const ledgerPath = join(host.home, 'data', 'dsh-superagent-workbench', 'repair-requests.json')
  const marker = `${JSON.stringify({ archivedAt: '2026-12-31T10:00:00.000Z', archivedBy: controllerSessionId })}\n`
  const features = ['live', 'legacy-archived', 'cold-archived', 'deleted-feature']
  for (const feature of features) {
    await mkdir(join(workspace, '.scratch', feature, 'issues'), { recursive: true })
    await writeFile(join(workspace, '.scratch', feature, 'spec.md'), `# ${feature}\n\nBuild the widget.\n`, 'utf8')
  }
  const recorded = new Map()
  for (const feature of features) {
    const result = await callTool(ctx, controller, PORTFOLIO_TOOL, repairArgs(workspace, {
      feature,
      task: `${feature}/01`,
      kind: 'authorization',
      risk: 'major',
      phenomenon: `The ${feature} change moves an authorization boundary.`,
    }))
    assert.equal(result.isError, false, result.text)
    recorded.set(feature, result.result.value.request.id)
  }

  // Legacy marker-only archive: spec and tickets stay readable in the live directory.
  await writeFile(join(workspace, '.scratch', 'legacy-archived', '.archive.json'), marker, 'utf8')
  // Modern compacted archive: live content moves to cold storage and the marker stays.
  const coldArchive = join(workspace, '.scratch', 'archive', 'cold-archived')
  await mkdir(coldArchive, { recursive: true })
  await import('node:fs/promises').then(({ rename }) => Promise.all([
    rename(join(workspace, '.scratch', 'cold-archived', 'spec.md'), join(coldArchive, 'spec.md')),
    rename(join(workspace, '.scratch', 'cold-archived', 'issues'), join(coldArchive, 'issues')),
  ]))
  await writeFile(join(workspace, '.scratch', 'cold-archived', '.archive.json'), marker, 'utf8')
  // Deleted feature directory: the ledger keeps the record, the directory is gone.
  await rm(join(workspace, '.scratch', 'deleted-feature'), { recursive: true, force: true })

  const ledgerBefore = await readFile(ledgerPath, 'utf8')
  const needYou = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'need_you', workspace })
  assert.equal(needYou.isError, false, needYou.text)
  const approvalRows = needYou.result.value.tasks.filter(row => row.source === 'repair-request')
  assert.deepEqual(approvalRows.map(row => row.id), [recorded.get('live')],
    'only the active feature keeps its major approval row')
  assert.equal(needYou.result.value.tasks.some(row => row.feature !== 'live'), false)

  const ledgerRead = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'repair_requests',
    workspace,
  })
  assert.equal(ledgerRead.isError, false, ledgerRead.text)
  assert.deepEqual(ledgerRead.result.value.requests.map(row => row.id), [recorded.get('live')],
    'the default repair_requests read view omits archived and deleted feature records')

  const openRead = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'repair_requests',
    workspace,
    requestStatus: 'open',
  })
  assert.equal(openRead.isError, false, openRead.text)
  assert.deepEqual(openRead.result.value.requests.map(row => row.id), [recorded.get('live')],
    'workspace and requestStatus filters keep working on the active read view')

  const ledgerAfter = await readFile(ledgerPath, 'utf8')
  assert.equal(ledgerAfter, ledgerBefore, 'reads neither delete nor rewrite the durable ledger')
  const stored = JSON.parse(ledgerAfter)
  for (const feature of features) {
    const id = recorded.get(feature)
    assert.equal(stored.requests[id].status, 'open', `${feature} record is kept in the ledger`)
  }
})
