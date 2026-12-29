import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  HUMAN_DECISION_CONVERSATION_KIND,
  HUMAN_DECISION_LINE_LIMIT,
  HUMAN_DECISION_TOPIC_LIMIT,
  HUMAN_DECISION_TITLE_LIMIT,
  HumanDecisionError,
  HumanDecisionStore,
  emptyHumanDecisionState,
  findHumanDecision,
  humanDecisionDetailFacts,
  humanDecisionId,
  humanDecisionStatePath,
  humanDecisionsForFeature,
  upsertHumanDecision,
} from '../src/human-decisions.js'
import type { HumanDecisionState, HumanDecisionWriteInput } from '../src/human-decisions.js'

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
      source: { kind: 'authorization', task: TASK } as unknown as HumanDecisionWriteInput['source'],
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
