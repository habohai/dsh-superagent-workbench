import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'
import {
  CONTEXT_BRIEF_BUDGET_TOKENS,
  classifyContextRecords,
  createContextBriefMessage,
  fitContextBrief,
} from '../src/context-brief.js'
import type { ContextBriefData } from '../src/context-brief.js'
import type { StoredContextRecord } from '../src/context-record.js'

const measure = (text: string): number => estimateMessage(createContextBriefMessage(text, '/tmp/workspace'))

function data(overrides: Partial<ContextBriefData> = {}): ContextBriefData {
  return {
    root: '/tmp/workspace',
    title: 'Test Workspace',
    repos: [],
    keyDocs: ['AGENTS.md', 'WORKSPACE.md', 'GLOSSARY.md'],
    records: [],
    ledgerWarnings: [],
    ...overrides,
  }
}

function record(overrides: Partial<StoredContextRecord> = {}): StoredContextRecord {
  return {
    id: 'ctx-1',
    date: '2026-12-01',
    author: 'user',
    origin: 'human-confirmed',
    status: 'confirmed',
    scope: [{ kind: 'repo', value: 'repo-a' }],
    statement: 'Decision.',
    openQuestions: [],
    supersedes: [],
    links: [],
    ...overrides,
  }
}

describe('context brief classification', () => {
  test('keeps human-confirmed decisions, pending questions, and excludes superseded records', () => {
    const { entries, warnings } = classifyContextRecords([
      record({ id: 'confirmed', date: '2026-12-01' }),
      record({ id: 'pending-human', date: '2026-12-02', status: 'pending' }),
      record({ id: 'pending-agent', date: '2026-12-03', origin: 'agent-inferred', status: 'pending' }),
      record({ id: 'old', date: '2026-12-04', status: 'superseded', supersededBy: 'replacement' }),
      record({ id: 'replacement', date: '2026-12-05' }),
    ])
    assert.deepEqual(entries.map(entry => entry.id), [
      'replacement',
      'pending-agent',
      'pending-human',
      'confirmed',
    ])
    assert.deepEqual(entries.map(entry => entry.area), ['confirmed', 'pending', 'pending', 'confirmed'])
    assert.deepEqual(warnings, [])
  })

  test('flags and keeps a human-confirmed record superseded by an agent-inferred record', () => {
    const { entries, warnings } = classifyContextRecords([
      record({
        id: 'human',
        status: 'superseded',
        supersededBy: 'inferred',
        statement: 'A human decision.',
      }),
      record({
        id: 'inferred',
        date: '2026-12-02',
        origin: 'agent-inferred',
        status: 'pending',
        supersedes: ['human'],
        statement: 'An inferred question.',
      }),
    ])
    const human = entries.find(entry => entry.id === 'human')
    assert.ok(human, 'the human-confirmed decision stays active')
    assert.equal(human.area, 'confirmed')
    assert.equal(human.status, 'confirmed')
    assert.match(warnings.join(' '), /Legacy flag: human was marked superseded by inferred \(agent-inferred\)/u)
  })

  test('hides a human-confirmed record superseded by another human-confirmed record', () => {
    const { entries, warnings } = classifyContextRecords([
      record({ id: 'old', status: 'superseded', supersededBy: 'new' }),
      record({ id: 'new', date: '2026-12-02', supersedes: ['old'] }),
    ])
    assert.deepEqual(entries.map(entry => entry.id), ['new'])
    assert.deepEqual(warnings, [])
  })

  test('keeps an inferred record out of the confirmed area even with a legacy confirmed status', () => {
    const { entries, warnings } = classifyContextRecords([
      record({ id: 'inferred', origin: 'agent-inferred', status: 'confirmed' }),
    ])
    assert.deepEqual(entries, [])
    assert.match(warnings.join(' '), /agent-inferred record inferred has confirmed status/u)
  })

  test('orders equal dates by ledger position, newest first', () => {
    const { entries } = classifyContextRecords([
      record({ id: 'first', date: '2026-12-01' }),
      record({ id: 'second', date: '2026-12-01' }),
    ])
    assert.deepEqual(entries.map(entry => entry.id), ['second', 'first'])
  })
})

describe('context brief fitting', () => {
  test('keeps all five recent records and the docs detail when they fit', () => {
    const records = Array.from({ length: 5 }, (_, index) => record({
      id: `ctx-${index + 1}`,
      date: `2026-12-0${index + 1}`,
      statement: `Short decision ${index + 1}.`,
    }))
    const result = fitContextBrief(data({ records }), measure)
    assert.ok(result.tokens <= CONTEXT_BRIEF_BUDGET_TOKENS)
    assert.match(result.text, /Key docs: AGENTS\.md, WORKSPACE\.md, GLOSSARY\.md/u)
    assert.deepEqual(
      [...result.text.matchAll(/^- (ctx-\d+) /gmu)].map(match => match[1]),
      ['ctx-5', 'ctx-4', 'ctx-3', 'ctx-2', 'ctx-1'],
    )
  })

  test('drops the oldest record before compressing docs detail', () => {
    const records = Array.from({ length: 5 }, (_, index) => record({
      id: `ctx-${index + 1}`,
      date: `2026-12-0${index + 1}`,
      statement: `Decision ${index + 1} ${'x'.repeat(320)} END`,
    }))
    const result = fitContextBrief(data({ records }), measure)
    assert.ok(result.tokens <= CONTEXT_BRIEF_BUDGET_TOKENS)
    assert.equal(result.text.includes('ctx-1 '), false)
    assert.ok(result.text.includes('ctx-5 '))
    assert.ok(result.text.includes('Key docs: '))
    assert.ok(result.text.includes('Docs index: WORKSPACE.md'))
    assert.ok(result.text.includes('Context ledger (full records): docs/notes/context.md'))
  })

  test('compresses docs detail before truncating the record body', () => {
    const statement = `BODYSTART-${'y'.repeat(1632)}-BODYEND`
    const result = fitContextBrief(data({ records: [record({ statement })] }), measure)
    assert.ok(result.tokens <= CONTEXT_BRIEF_BUDGET_TOKENS)
    assert.equal(result.text.includes('Key docs:'), false)
    assert.ok(result.text.includes('BODYSTART-'))
    assert.ok(result.text.includes('-BODYEND'))
  })

  test('truncates the record body before dropping the record section and always keeps pointers', () => {
    const result = fitContextBrief(data({
      records: [record({ statement: `BODYLONG-${'z'.repeat(4000)}-BODYEND` })],
    }), measure)
    assert.ok(result.tokens <= CONTEXT_BRIEF_BUDGET_TOKENS)
    assert.match(result.text, /- ctx-1 \[confirmed, human-confirmed\] /u)
    assert.match(result.text, /…/u)
    assert.equal(result.text.includes('-BODYEND'), false)
    assert.ok(result.text.includes('Docs index: WORKSPACE.md'))
    assert.ok(result.text.includes('Context ledger (full records): docs/notes/context.md'))
  })

  test('fits pathological title, root, and repository input while keeping pointers', () => {
    const result = fitContextBrief(data({
      title: `TITLE-${'t'.repeat(4000)}`,
      root: `/tmp/${'r'.repeat(4000)}`,
      repos: Array.from({ length: 30 }, (_, index) => ({
        slot: `repo-${index}`,
        branch: `branch-${'b'.repeat(60)}`,
      })),
      records: [record({ statement: 'Decision.' })],
    }), measure)
    assert.ok(result.tokens <= CONTEXT_BRIEF_BUDGET_TOKENS)
    assert.ok(result.text.includes('Docs index: WORKSPACE.md'))
    assert.ok(result.text.includes('Context ledger (full records): docs/notes/context.md'))
  })
})
