import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AUTHORIZATION_DECISION_SOURCE_KIND,
  AUTHORIZATION_DECISION_TASK,
  HUMAN_DECISION_CONVERSATION_KIND,
  HUMAN_DECISION_LINE_LIMIT,
  HUMAN_DECISION_TOPIC_LIMIT,
  HUMAN_DECISION_TITLE_LIMIT,
  HumanDecisionError,
  HumanDecisionStore,
  authorizationDecisionInput,
  authorizationDecisionText,
  emptyHumanDecisionState,
  findHumanDecision,
  humanDecisionDetailFacts,
  humanDecisionId,
  humanDecisionStatePath,
  humanDecisionsForFeature,
  upsertAuthorizationDecision,
  upsertHumanDecision,
} from '../src/human-decisions.js'
import type { HumanDecisionState, HumanDecisionWriteInput } from '../src/human-decisions.js'
import { readRepairRequestHuman, requestRepair } from '../src/repair-requests.js'
import type { RepairRequestState } from '../src/repair-requests.js'

const WORKSPACE = '/workspace/human-decisions'
const FEATURE = 'demo'
const TASK = 'demo/03-decide'
const AT = '2026-12-29T10:00:00.000Z'

function input(overrides: Partial<HumanDecisionWriteInput> = {}): HumanDecisionWriteInput {
  const task = overrides.task ?? TASK
  return {
    workspace: WORKSPACE,
    feature: FEATURE,
    task,
    title: 'Choose the write scope',
    decide: 'Allow src/outside-scope.ts?',
    whyNow: 'The ticket stopped because the write scope is too narrow.',
    recommendation: 'Widen the write scope and rerun the ticket.',
    howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    source: { kind: 'needs-decision', task, title: 'Choose the write scope' },
    details: { execution: 'needs-decision', lastExecution: 4, lastExecutionStatus: 'needs-decision' },
    at: AT,
    ...overrides,
  }
}

function conversationInput(overrides: Partial<HumanDecisionWriteInput> = {}): HumanDecisionWriteInput {
  const topic = overrides.topic ?? 'open-repair-ticket'
  return {
    workspace: WORKSPACE,
    feature: FEATURE,
    topic,
    title: 'Open a separate repair ticket?',
    decide: 'Should this acceptance fix become its own repair ticket?',
    whyNow: 'The repair would touch the integration script, outside this feature.',
    recommendation: 'Open one repair ticket and keep this feature closed.',
    howToReply: 'Reply 1 to open it / 2 to skip it / 3 to hold.',
    source: { kind: HUMAN_DECISION_CONVERSATION_KIND, topic },
    at: AT,
    ...overrides,
  }
}

async function withStore(
  run: (store: HumanDecisionStore, directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'human-decisions-'))
  try {
    await run(new HumanDecisionStore(join(directory, 'human-decisions.json')), directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('the id is stable for one ticket identity and differs across workspace, feature and task', () => {
  const id = humanDecisionId({ workspace: WORKSPACE, feature: FEATURE, task: TASK })
  assert.equal(id, humanDecisionId({ workspace: WORKSPACE, feature: FEATURE, task: TASK }))
  assert.match(id, /^hd-[0-9a-f]{24}$/u)
  assert.notEqual(id, humanDecisionId({ workspace: '/other', feature: FEATURE, task: TASK }))
  assert.notEqual(id, humanDecisionId({ workspace: WORKSPACE, feature: 'other', task: TASK }))
  assert.notEqual(id, humanDecisionId({ workspace: WORKSPACE, feature: FEATURE, task: 'demo/04' }))
})

test('the plugin data ledger path stays under the plugin data directory', () => {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = '/tmp/dsh-home-fixture'
  try {
    assert.equal(
      humanDecisionStatePath(),
      '/tmp/dsh-home-fixture/data/dsh-superagent-workbench/human-decisions.json',
    )
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('the first write creates version 1 with the written text, source and details', () => {
  const state = emptyHumanDecisionState()
  const result = upsertHumanDecision(state, input())
  assert.equal(result.created, true)
  assert.equal(result.versionChanged, true)
  assert.equal(result.changed, true)
  assert.deepEqual(result.request, {
    id: humanDecisionId({ workspace: WORKSPACE, feature: FEATURE, task: TASK }),
    workspace: WORKSPACE,
    feature: FEATURE,
    task: TASK,
    title: 'Choose the write scope',
    decide: 'Allow src/outside-scope.ts?',
    whyNow: 'The ticket stopped because the write scope is too narrow.',
    recommendation: 'Widen the write scope and rerun the ticket.',
    howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    source: { kind: 'needs-decision', task: TASK, title: 'Choose the write scope' },
    details: { execution: 'needs-decision', lastExecution: 4, lastExecutionStatus: 'needs-decision' },
    version: 1,
    createdAt: AT,
    updatedAt: AT,
  })
})

test('identical text keeps the version and a changed line bumps it once', () => {
  const state = emptyHumanDecisionState()
  const first = upsertHumanDecision(state, input())
  const again = upsertHumanDecision(state, input({ at: '2026-12-29T10:05:00.000Z' }))
  assert.equal(again.created, false)
  assert.equal(again.versionChanged, false)
  assert.equal(again.changed, false)
  assert.equal(again.request.version, 1)
  assert.equal(again.request.createdAt, AT)
  assert.equal(again.request.updatedAt, AT, 'an unchanged rewrite does not move updatedAt')

  const widened = upsertHumanDecision(state, input({
    recommendation: 'Widen the write scope to src/outside-scope.ts and rerun the ticket.',
    at: '2026-12-29T10:10:00.000Z',
  }))
  assert.equal(widened.request.id, first.request.id, 'the id survives an update')
  assert.equal(widened.request.version, 2)
  assert.equal(widened.versionChanged, true)
  assert.equal(widened.request.updatedAt, '2026-12-29T10:10:00.000Z')
  assert.equal(widened.request.title, first.request.title, 'untouched lines are kept verbatim')
})

test('detail-only refreshes never bump the notification version', () => {
  const state = emptyHumanDecisionState()
  upsertHumanDecision(state, input())
  const refreshed = upsertHumanDecision(state, input({
    details: {
      execution: 'needs-decision',
      lastExecution: 5,
      lastExecutionStatus: 'needs-decision',
      summary: 'a newer Worker report',
      unresolved: ['still outside the write scope'],
      needs: ['answer'],
      file: '.scratch/demo/issues/03-decide.md',
    },
    at: '2026-12-29T10:20:00.000Z',
  }))
  assert.equal(refreshed.versionChanged, false)
  assert.equal(refreshed.changed, true)
  assert.equal(refreshed.request.version, 1, 'details are not part of the message, so they do not re-notify')
  assert.equal(refreshed.request.details?.lastExecution, 5)
  assert.deepEqual(refreshed.request.details?.unresolved, ['still outside the write scope'])
})

test('blank, multi-line or over-long fields are refused with a readable reason', () => {
  const state = emptyHumanDecisionState()
  for (const field of ['title', 'decide', 'whyNow', 'recommendation', 'howToReply'] as const) {
    assert.throws(
      () => upsertHumanDecision(state, input({ [field]: '   ' })),
      /non-empty/u,
      `${field} is mandatory`,
    )
    assert.throws(
      () => upsertHumanDecision(state, input({ [field]: 'two\nlines' })),
      /must be one line/u,
      `${field} is one line`,
    )
  }
  assert.throws(
    () => upsertHumanDecision(state, input({ title: 'x'.repeat(HUMAN_DECISION_TITLE_LIMIT + 1) })),
    /longer than/u,
  )
  assert.throws(
    () => upsertHumanDecision(state, input({ decide: 'x'.repeat(HUMAN_DECISION_LINE_LIMIT + 1) })),
    /longer than/u,
  )
  assert.throws(
    () => upsertHumanDecision(state, input({
      source: { kind: 'repair-request', task: TASK } as unknown as HumanDecisionWriteInput['source'],
    })),
    /can only come from/u,
  )
  assert.throws(
    () => upsertHumanDecision(state, input({ source: { kind: 'needs-decision', task: 'demo/04' } })),
    /names ticket/u,
  )
  assert.throws(
    () => upsertHumanDecision(state, input({
      task: 'demo/03',
      details: { execution: 'needs-decision', lastExecution: 0 },
    })),
    /positive integer/u,
  )
  assert.equal(Object.keys(state.requests).length, 0, 'a refused write leaves no record behind')
})

test('the ledger round-trips across store instances and keeps the four written lines', async () => {
  await withStore(async (store) => {
    const written = await store.run(state => upsertHumanDecision(state, input()))
    const reopened = await new HumanDecisionStore(store.path()).read()
    assert.deepEqual(reopened.requests[written.request.id], written.request)
    assert.equal(reopened.version, 1)
    const raw = await readFile(store.path(), 'utf8')
    assert.match(raw, /"version": 1/u)
    assert.match(raw, /"title": "Choose the write scope"/u)
  })
})

test('a missing ledger reads as empty; a malformed one is a readable state error', async () => {
  await withStore(async (store, directory) => {
    assert.deepEqual(await new HumanDecisionStore(join(directory, 'absent.json')).read(), {
      version: 1,
      requests: {},
    })

    const brokenJson = join(directory, 'broken.json')
    await writeFile(brokenJson, '{ not json', 'utf8')
    await assert.rejects(
      () => new HumanDecisionStore(brokenJson).read(),
      (error: unknown) => error instanceof HumanDecisionError
        && error.code === 'state-invalid'
        && /not valid JSON/u.test(error.message),
    )

    const wrongShape = join(directory, 'wrong.json')
    await writeFile(wrongShape, JSON.stringify({ version: 1, requests: { a: { id: 'b' } } }), 'utf8')
    await assert.rejects(
      () => new HumanDecisionStore(wrongShape).read(),
      (error: unknown) => error instanceof HumanDecisionError && /must match its key/u.test(error.message),
    )

    const unsupported = join(directory, 'v2.json')
    await writeFile(unsupported, JSON.stringify({ version: 2, requests: {} }), 'utf8')
    await assert.rejects(
      () => new HumanDecisionStore(unsupported).read(),
      (error: unknown) => error instanceof HumanDecisionError && /unsupported version/u.test(error.message),
    )
    assert.equal(store.path().endsWith('human-decisions.json'), true)
  })
})

test('concurrent writes to one ledger file are serialized and keep every request', async () => {
  await withStore(async (store) => {
    await Promise.all([
      store.run(state => upsertHumanDecision(state, input({ task: 'demo/03-a' }))),
      store.run(state => upsertHumanDecision(state, input({ task: 'demo/04-b', title: 'Pick a branch' }))),
      store.run(state => upsertHumanDecision(state, input({ task: 'demo/05-c', title: 'Approve the plan' }))),
    ])
    const state = await store.read()
    assert.deepEqual(
      Object.values(state.requests).map(request => request.task).sort(),
      ['demo/03-a', 'demo/04-b', 'demo/05-c'],
    )
  })
})

test('feature queries filter by workspace and feature, and lookups use the ticket identity', () => {
  const state = emptyHumanDecisionState()
  upsertHumanDecision(state, input({ task: 'demo/04-second', title: 'Second request' }))
  upsertHumanDecision(state, input())
  upsertHumanDecision(state, input({
    workspace: '/workspace/other',
    task: 'demo/01-other',
    source: { kind: 'needs-decision', task: 'demo/01-other' },
  }))
  upsertHumanDecision(state, conversationInput())
  const requests = humanDecisionsForFeature(state, WORKSPACE, FEATURE)
  assert.deepEqual(requests.map(request => request.task ?? request.topic), [
    'demo/03-decide',
    'demo/04-second',
    'open-repair-ticket',
  ], 'requests of one feature are sorted by their ticket id or conversation topic')
  assert.equal(humanDecisionsForFeature(state, '/workspace/other', FEATURE).length, 1)
  assert.equal(
    findHumanDecision(state, { workspace: WORKSPACE, feature: FEATURE, task: TASK })?.title,
    'Choose the write scope',
  )
  assert.equal(
    findHumanDecision(state, { workspace: WORKSPACE, feature: FEATURE, task: 'demo/99-missing' }),
    undefined,
  )
})

test('the detail facts name the feature-qualified ticket and repeat the handling record', () => {
  const request = upsertHumanDecision(emptyHumanDecisionState(), input({
    details: {
      execution: 'needs-decision',
      lastExecution: 3,
      lastExecutionStatus: 'failed',
      summary: 'The acceptance run failed on the stale fixture.',
      continuation: 'Re-run the live acceptance after fixing the fixture.',
      unresolved: ['Confirm the stale fixture before closing.'],
      needs: ['answer'],
      file: `.scratch/${FEATURE}/issues/03-decide.md`,
    },
  })).request
  const facts = humanDecisionDetailFacts(request)
  assert.equal(facts.title, request.title)
  assert.equal(facts.task, `${FEATURE}/${TASK}`, 'the detail names the feature-qualified ticket')
  assert.equal(facts.whyNow, request.whyNow)
  assert.equal(facts.recommendation, request.recommendation)
  assert.equal(facts.howToReply, request.howToReply)
  assert.equal(facts.sourceTitle, 'Choose the write scope')
  assert.equal(facts.details?.lastExecution, 3)
  assert.equal(facts.details?.lastExecutionStatus, 'failed')
  assert.deepEqual(facts.details?.unresolved, ['Confirm the stale fixture before closing.'])
  assert.deepEqual(facts.details?.needs, ['answer'])
  // The main card never renders these facts; only the detail view does.
  for (const technical of ['.scratch/', 'worker-session:', 'stack']) {
    assert.equal(facts.task.includes(technical), false)
  }
})

test('a needs-decision id keeps the exact ticket digest it had before conversation questions', () => {
  assert.equal(
    humanDecisionId({ workspace: WORKSPACE, feature: FEATURE, task: TASK }),
    'hd-c5cf6b76a50789f2198027d7',
    'existing records must keep their id, or a restart would create a duplicate request',
  )
})

test('a conversation question needs no ticket: its id follows the topic and it keeps the same record on update', () => {
  const state = emptyHumanDecisionState()
  const first = upsertHumanDecision(state, conversationInput())
  assert.equal(first.created, true)
  assert.equal(first.request.task, undefined, 'a conversation question belongs to no ticket')
  assert.equal(first.request.topic, 'open-repair-ticket')
  assert.equal(first.request.source.kind, HUMAN_DECISION_CONVERSATION_KIND)
  assert.deepEqual(first.request.source, { kind: HUMAN_DECISION_CONVERSATION_KIND, topic: 'open-repair-ticket' })
  assert.equal(first.request.details, undefined, 'no ticket detail data is invented')
  assert.equal(
    first.request.id,
    humanDecisionId({ workspace: WORKSPACE, feature: FEATURE, topic: 'open-repair-ticket' }),
  )
  assert.notEqual(first.request.id, humanDecisionId({ workspace: WORKSPACE, feature: FEATURE, topic: 'other' }))
  assert.notEqual(first.request.id, humanDecisionId({ workspace: WORKSPACE, feature: FEATURE, task: TASK }),
    'a conversation topic and a ticket never share an id')

  const again = upsertHumanDecision(state, conversationInput({ at: '2026-12-29T11:00:00.000Z' }))
  assert.equal(again.created, false)
  assert.equal(again.versionChanged, false)
  assert.equal(again.request.version, 1, 'identical conversation text notifies nothing again')

  const updated = upsertHumanDecision(state, conversationInput({
    recommendation: 'Open two repair tickets, one per failing check.',
    at: '2026-12-29T11:30:00.000Z',
  }))
  assert.equal(updated.request.id, first.request.id, 'the same topic updates the same request')
  assert.equal(updated.request.version, 2)

  const other = upsertHumanDecision(state, conversationInput({
    topic: 'change-scope',
    source: { kind: HUMAN_DECISION_CONVERSATION_KIND, topic: 'change-scope' },
  }))
  assert.notEqual(other.request.id, first.request.id, 'another topic is another question')
  assert.equal(Object.keys(state.requests).length, 2)
})

test('a conversation question cannot name a ticket and a ticket escalation still requires one', () => {
  const state = emptyHumanDecisionState()
  assert.throws(
    () => upsertHumanDecision(state, conversationInput({ task: TASK })),
    /cannot also belong/u,
    'one request belongs to a ticket or to a conversation topic, never to both',
  )
  assert.throws(
    () => upsertHumanDecision(state, conversationInput({
      source: { kind: 'needs-decision', task: TASK } as unknown as HumanDecisionWriteInput['source'],
    })),
    /requires the Task id/u,
  )
  assert.throws(
    () => upsertHumanDecision(state, conversationInput({
      topic: 'one',
      source: { kind: HUMAN_DECISION_CONVERSATION_KIND, topic: 'two' },
    })),
    /names topic/u,
  )
  assert.throws(
    () => upsertHumanDecision(state, conversationInput({ topic: 'x'.repeat(HUMAN_DECISION_TOPIC_LIMIT + 1) })),
    /longer than/u,
  )
  assert.equal(Object.keys(state.requests).length, 0, 'a refused conversation write leaves no record behind')
})

test('conversation detail facts name the source and repeat the optional note', () => {
  const request = upsertHumanDecision(emptyHumanDecisionState(), conversationInput({
    details: { note: 'The repair touches the integration script.' },
  })).request
  const facts = humanDecisionDetailFacts(request)
  assert.equal(facts.task, undefined, 'a conversation question names no ticket number')
  assert.equal(facts.topic, 'open-repair-ticket')
  assert.equal(facts.sourceTitle, undefined)
  assert.equal(facts.whyNow, request.whyNow)
  assert.equal(facts.details?.note, 'The repair touches the integration script.')
})

test('a conversation question with no detail data round-trips across store instances', async () => {
  await withStore(async (store) => {
    const written = await store.run(state => upsertHumanDecision(state, conversationInput()))
    const reopened = await new HumanDecisionStore(store.path()).read()
    assert.deepEqual(reopened.requests[written.request.id], written.request)
    const raw = await readFile(store.path(), 'utf8')
    assert.match(raw, /"kind": "conversation"/u)
    assert.match(raw, /"topic": "open-repair-ticket"/u)
    assert.equal(raw.includes('"task"'), false, 'a conversation record stores no ticket field')
    assert.equal(raw.includes('"details"'), false, 'a conversation record may have no detail block')
  })
})

test('the stored ledger keeps only the written text, source and detail data', async () => {
  await withStore(async (store) => {
    const written = await store.run(state => upsertHumanDecision(state, input()))
    const keys = Object.keys(written.request).sort()
    assert.deepEqual(keys, [
      'createdAt',
      'decide',
      'details',
      'feature',
      'howToReply',
      'id',
      'recommendation',
      'source',
      'task',
      'title',
      'updatedAt',
      'version',
      'whyNow',
      'workspace',
    ], 'the record has no Worker, session, UUID or stack field to leak into a message')
  })
})

test('a major repair request written text never enters the human-decision ledger', async () => {
  // The 02 ledger is the needs-decision escalation record. A 06 major repair
  // request keeps its written text on the repair-request row, so the two
  // sources cannot overwrite each other's id or dedupe slot.
  const repairs: RepairRequestState = { version: 1, requests: {} }
  const created = requestRepair(repairs, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/06',
    kind: 'authorization',
    risk: 'major',
    phenomenon: 'The requested change moves an authorization boundary.',
    human: {
      title: 'Allow the extra write scope',
      decide: 'May this repair touch code outside the ticket write scope?',
      whyNow: 'Without it the rerun is refused again.',
      recommendation: 'Widen this one scope, then let the Domain Lead close it.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    },
    actor: { role: 'portfolio-controller', sessionId: 'controller-session' },
  })
  const decisions = emptyHumanDecisionState()
  assert.deepEqual(humanDecisionsForFeature(decisions, '/ws/one', 'alpha'), [],
    'a repair request creates no decision record')
  assert.equal(findHumanDecision(decisions, { workspace: '/ws/one', feature: 'alpha', task: 'alpha/06' }), undefined)
  assert.equal(created.request.human?.version, 1)
  assert.equal(readRepairRequestHuman(created.request)?.title, 'Allow the extra write scope')
})

test('a mutation that changes nothing never rewrites the ledger', async () => {
  await withStore(async (store) => {
    // The authorization source re-observes the same need on every transition:
    // an unchanged upsert must not create or rewrite the file.
    await store.run(() => undefined)
    await assert.rejects(
      () => stat(store.path()),
      (error: unknown) => error !== null && typeof error === 'object'
        && (error as { code?: unknown }).code === 'ENOENT',
      'a no-op mutation does not create the ledger',
    )

    const written = await store.run(state => upsertHumanDecision(state, input()))
    const before = await readFile(store.path(), 'utf8')
    const replay = await store.run(state => upsertHumanDecision(state, input()))
    assert.equal(replay.changed, false)
    assert.equal(replay.request.id, written.request.id)
    assert.equal(await readFile(store.path(), 'utf8'), before, 'identical content is not rewritten')
  })
})

/* -------------------------------------------------------------------------- */
/* The authorization source (human-friendly-notifications/05)                  */
/* -------------------------------------------------------------------------- */

/** Every character string a person would read in one request. */
function readableLines(request: {
  title: string
  decide: string
  whyNow: string
  recommendation: string
  howToReply: string
}): string {
  return [request.title, request.decide, request.whyNow, request.recommendation, request.howToReply]
    .join('\n')
}

test('the system-written authorization request is one title plus four lines and leaks no internal name', () => {
  const state = emptyHumanDecisionState()
  const outcome = upsertAuthorizationDecision(state, {
    workspace: WORKSPACE,
    feature: FEATURE,
    language: 'en',
    ready: ['demo/01-first', 'demo/02-second'],
    at: AT,
  })
  const request = outcome.request
  assert.equal(outcome.created, true)
  assert.equal(request.version, 1)
  assert.equal(request.task, AUTHORIZATION_DECISION_TASK)
  assert.deepEqual(request.source, { kind: AUTHORIZATION_DECISION_SOURCE_KIND, task: AUTHORIZATION_DECISION_TASK })
  assert.equal(request.details?.execution, 'blocked', 'the synthetic row waits as blocked')
  assert.deepEqual(request.details?.scope, ['demo/01-first', 'demo/02-second'])

  const text = authorizationDecisionText('en')
  assert.deepEqual(
    {
      title: request.title,
      decide: request.decide,
      whyNow: request.whyNow,
      recommendation: request.recommendation,
      howToReply: request.howToReply,
    },
    text,
    'the record carries exactly the system-written title and four lines',
  )

  // The message is the written text only: no feature directory (the internal
  // name), no ticket id, no Worker, no UUID, no stack trace and no tool name.
  const message = readableLines(request)
  for (const technical of [FEATURE, 'demo/', '.scratch', 'worker', 'session:', 'stack', 'superagent_', 'feishu', 'lark']) {
    assert.equal(message.toLowerCase().includes(technical.toLowerCase()), false, `${technical} stays off the card`)
  }
  assert.equal(request.title.includes('\n'), false)
  for (const line of [request.decide, request.whyNow, request.recommendation, request.howToReply]) {
    assert.equal(line.includes('\n'), false, 'each of the four lines is one line')
  }
})

test('the authorization text is written in the Host language and still names no internal id', () => {
  const zh = authorizationDecisionText('zh')
  const en = authorizationDecisionText('en')
  assert.notDeepEqual(zh, en)
  assert.deepEqual(zh, {
    title: '有一项需求需要运行，是否授权？',
    decide: '有一项需求已经准备好，需要运行一次。现在授权吗？',
    whyNow: '它还没有运行授权，所以我不能开始。',
    recommendation: '我的建议：授权这一次运行，让已经准备好的工作开始。',
    howToReply: '点「按建议办」= 授权这一次运行；点「我有其他想法」= 先改范围；点「先放着」= 暂不运行。',
  })
  assert.deepEqual(en, {
    title: 'A requirement needs a run — authorize?',
    decide: 'A requirement is ready and needs one run. Authorize it now?',
    whyNow: 'It has no run authorization yet, so I cannot start.',
    recommendation: 'My recommendation: authorize this one run so the ready work starts.',
    howToReply: 'Tap "Act on the suggestion" to authorize this one run; "I have another idea" to change the scope first; "Leave it for now" to hold.',
  })
  assert.match(zh.title, /需求需要运行/u)
  assert.match(zh.decide, /需要运行一次/u)
  assert.match(zh.howToReply, /按建议办.*授权这一次运行/u)
  assert.doesNotMatch(zh.howToReply, /面板确认/u)
  assert.match(en.title, /requirement needs a run/u)
  assert.match(en.decide, /needs one run/u)
  assert.match(en.howToReply, /Act on the suggestion.*authorize this one run/u)
  assert.doesNotMatch(en.howToReply, /confirm the grant|panel/u)
  for (const text of [zh, en]) {
    const message = readableLines(text)
    assert.equal(message.includes(FEATURE), false, 'the feature directory never appears')
    assert.equal(/demo\/\d/u.test(message), false, 'no ticket number appears')
    for (const technical of ['worker', 'uuid', 'stack', 'superagent_', 'feishu', 'lark']) {
      assert.equal(message.toLowerCase().includes(technical), false, `${technical} stays off the card`)
    }
  }
})

test('an authorization record written with the old copy moves to the new copy once', () => {
  const state = emptyHumanDecisionState()
  const seed = authorizationDecisionInput({
    workspace: WORKSPACE,
    feature: FEATURE,
    language: 'en',
    ready: ['demo/01-first'],
    at: AT,
  })
  const prior = upsertHumanDecision(state, {
    ...seed,
    title: 'Run authorization needed',
    decide: 'Should I authorize one run for this work now?',
    whyNow: 'The work is ready, but no run authorization covers it, so I cannot start yet.',
    recommendation: 'My recommendation: authorize one run so the ready work can start.',
    howToReply: 'Tap "Act on the suggestion" to agree (you still confirm the grant in the panel); '
      + '"I have another idea" to change the scope; "Leave it for now" to hold.',
  })
  assert.equal(prior.request.version, 1)

  const rewritten = upsertAuthorizationDecision(state, {
    workspace: WORKSPACE,
    feature: FEATURE,
    language: 'en',
    ready: ['demo/01-first'],
    at: '2026-12-29T11:00:00.000Z',
  })
  assert.equal(rewritten.versionChanged, true)
  assert.equal(rewritten.request.version, 2, 'the old text moves to the new copy exactly once')
  assert.equal(rewritten.request.id, prior.request.id)
  assert.equal(rewritten.request.title, 'A requirement needs a run — authorize?')
  assert.equal(rewritten.request.decide, 'A requirement is ready and needs one run. Authorize it now?')
  assert.equal(rewritten.request.whyNow, 'It has no run authorization yet, so I cannot start.')
  assert.equal(rewritten.request.recommendation, 'My recommendation: authorize this one run so the ready work starts.')
  assert.equal(
    rewritten.request.howToReply,
    'Tap "Act on the suggestion" to authorize this one run; "I have another idea" to change the scope first; "Leave it for now" to hold.',
  )

  const repeat = upsertAuthorizationDecision(state, {
    workspace: WORKSPACE,
    feature: FEATURE,
    language: 'en',
    ready: ['demo/01-first'],
    at: '2026-12-29T12:00:00.000Z',
  })
  assert.equal(repeat.versionChanged, false)
  assert.equal(repeat.request.version, 2, 're-observing the new copy does not bump the version again')
})

test('one authorization need keeps its id and version, and a rewritten text moves the version once', () => {
  const state = emptyHumanDecisionState()
  const first = upsertAuthorizationDecision(state, {
    workspace: WORKSPACE,
    feature: FEATURE,
    language: 'en',
    ready: ['demo/01-first'],
    at: AT,
  })
  assert.equal(first.versionChanged, true)
  const id = first.request.id

  // Re-observing the same need rewrites identical text: same id, same version,
  // same timestamps, and the notification dedupe therefore sends nothing.
  const repeat = upsertAuthorizationDecision(state, {
    workspace: WORKSPACE,
    feature: FEATURE,
    language: 'en',
    ready: ['demo/01-first'],
    at: '2026-12-29T11:00:00.000Z',
  })
  assert.equal(repeat.created, false)
  assert.equal(repeat.versionChanged, false)
  assert.equal(repeat.changed, false)
  assert.equal(repeat.request.id, id)
  assert.equal(repeat.request.version, 1)
  assert.equal(repeat.request.updatedAt, AT)

  // The Host language is part of the written text: a switch rewrites the record
  // and bumps the version exactly once; the next English observation bumps it
  // back, and neither ever repeats for the same language.
  const zh = upsertAuthorizationDecision(state, {
    workspace: WORKSPACE,
    feature: FEATURE,
    language: 'zh',
    ready: ['demo/01-first'],
    at: '2026-12-29T12:00:00.000Z',
  })
  assert.equal(zh.versionChanged, true)
  assert.equal(zh.request.version, 2)
  assert.equal(zh.request.id, id, 'a text update keeps the id (and therefore the detail link)')
  const zhAgain = upsertAuthorizationDecision(state, {
    workspace: WORKSPACE,
    feature: FEATURE,
    language: 'zh',
    ready: ['demo/01-first'],
    at: '2026-12-29T13:00:00.000Z',
  })
  assert.equal(zhAgain.versionChanged, false)
  assert.equal(zhAgain.request.version, 2)
})

test('the authorization detail facts name the feature scope and the ready Tasks', () => {
  const request = upsertAuthorizationDecision(emptyHumanDecisionState(), {
    workspace: WORKSPACE,
    feature: FEATURE,
    language: 'en',
    ready: ['demo/01-first', 'demo/02-second'],
    at: AT,
  }).request
  const facts = humanDecisionDetailFacts(request)
  assert.equal(facts.kind, 'authorization')
  assert.equal(facts.task, FEATURE, 'the detail names the feature, not a fake ticket number')
  assert.deepEqual(facts.details?.scope, ['demo/01-first', 'demo/02-second'])
  assert.equal(facts.details?.execution, 'blocked')
  assert.equal(facts.sourceTitle, undefined)
  // The needs-decision source keeps naming the feature-qualified ticket.
  const ticketFacts = humanDecisionDetailFacts(
    upsertHumanDecision(emptyHumanDecisionState(), input()).request,
  )
  assert.equal(ticketFacts.kind, 'needs-decision')
  assert.equal(ticketFacts.task, `${FEATURE}/${TASK}`)
})

test('an authorization record round-trips through the ledger and sorts beside the ticket requests', async () => {
  await withStore(async (store) => {
    const written = await store.run(state => upsertAuthorizationDecision(state, {
      workspace: WORKSPACE,
      feature: FEATURE,
      language: 'zh',
      ready: ['demo/01-first'],
      at: AT,
    }))
    await store.run(state => upsertHumanDecision(state, input()))
    const reopened = await new HumanDecisionStore(store.path()).read()
    assert.deepEqual(reopened.requests[written.request.id], written.request)
    assert.deepEqual(
      humanDecisionsForFeature(reopened, WORKSPACE, FEATURE).map(request => request.source.kind),
      ['authorization', 'needs-decision'],
      'both sources live in one ledger and stay ordered by task id',
    )
    assert.equal(
      findHumanDecision(reopened, {
        workspace: WORKSPACE,
        feature: FEATURE,
        task: AUTHORIZATION_DECISION_TASK,
      })?.source.kind,
      'authorization',
    )
  })
})

test('an unknown source kind in the ledger is a readable state error', async () => {
  await withStore(async (store, directory) => {
    const bad = join(directory, 'bad-source.json')
    const record = upsertAuthorizationDecision(emptyHumanDecisionState(), {
      workspace: WORKSPACE,
      feature: FEATURE,
      language: 'en',
      at: AT,
    }).request
    await writeFile(bad, JSON.stringify({
      version: 1,
      requests: { [record.id]: { ...record, source: { kind: 'repair-request', task: 'authorization' } } },
    }), 'utf8')
    await assert.rejects(
      () => new HumanDecisionStore(bad).read(),
      (error: unknown) => error instanceof HumanDecisionError
        && error.code === 'state-invalid'
        && /source\.kind must be one of/u.test(error.message),
    )
  })
})

test('the authorization write input is the one shape the Task operations store', () => {
  const writeInput = authorizationDecisionInput({
    workspace: WORKSPACE,
    feature: FEATURE,
    language: 'en',
    ready: ['  demo/01-first  ', ''],
    at: AT,
  })
  assert.equal(writeInput.task, AUTHORIZATION_DECISION_TASK)
  assert.deepEqual(writeInput.source, { kind: 'authorization', task: AUTHORIZATION_DECISION_TASK })
  assert.deepEqual(writeInput.details, { execution: 'blocked', scope: ['demo/01-first'] })
  assert.equal(writeInput.at, AT)
  const enText = authorizationDecisionText('en')
  assert.deepEqual(
    {
      title: writeInput.title,
      decide: writeInput.decide,
      whyNow: writeInput.whyNow,
      recommendation: writeInput.recommendation,
      howToReply: writeInput.howToReply,
    },
    enText,
    'the written request carries the new title and four lines',
  )
  const noScope = authorizationDecisionInput({
    workspace: WORKSPACE,
    feature: FEATURE,
    language: 'en',
    ready: [],
  })
  assert.deepEqual(noScope.details, { execution: 'blocked' }, 'an empty scope adds no detail row')
  assert.equal(noScope.at, undefined, 'the caller supplies the clock')
})
