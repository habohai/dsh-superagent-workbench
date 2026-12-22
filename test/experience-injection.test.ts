import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EXPERIENCE_MATCH_LIMIT,
  experienceCauseForRunStop,
  rankExperienceRecords,
  renderExperienceHint,
  renderExperienceSummary,
  summarizeExperience,
  withExperienceTimeout,
} from '../src/experience-injection.js'
import type { ExperienceRecord } from '../src/experience-injection.js'

function record(overrides: Partial<ExperienceRecord> & Pick<ExperienceRecord, 'id'>): ExperienceRecord {
  return {
    task: `demo/${overrides.id.slice(-2)}`,
    phenomenon: 'Observed a failure.',
    conclusion: 'Fixed it.',
    cause: '',
    files: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

test('injection A returns at most three entries ordered by write-scope overlap then title', () => {
  const records: ExperienceRecord[] = [
    record({
      id: 'one',
      task: 'process-hygiene/01',
      conclusion: 'One shared file was not enough.',
      files: ['src/a.ts'],
      createdAt: '2026-01-01T00:00:00.000Z',
    }),
    record({
      id: 'two',
      task: 'process-hygiene/02',
      conclusion: 'Both write-scope files were touched before.',
      files: ['src/a.ts', 'src/b.ts'],
      createdAt: '2026-01-02T00:00:00.000Z',
    }),
    record({
      id: 'three',
      task: 'process-hygiene/03',
      conclusion: 'The other shared file was touched before.',
      files: ['src/b.ts'],
      createdAt: '2026-01-03T00:00:00.000Z',
    }),
    record({
      id: 'four',
      task: 'process-hygiene/04',
      conclusion: 'Only the title matched.',
      files: ['src/z.ts'],
      createdAt: '2026-01-04T00:00:00.000Z',
    }),
    record({
      id: 'five',
      task: 'process-hygiene/05',
      conclusion: 'Nothing matched at all.',
      files: ['src/z.ts'],
      createdAt: '2026-01-05T00:00:00.000Z',
    }),
  ]
  const matches = rankExperienceRecords(records, {
    files: ['src/a.ts', 'src/b.ts'],
    title: 'Only the title matched',
  })
  assert.equal(matches.length, EXPERIENCE_MATCH_LIMIT, 'the cap is exactly three entries')
  assert.equal(matches[0]?.id, 'two', 'two shared files rank above one')
  assert.deepEqual(
    matches.map(match => match.fileHits),
    [2, 1, 1],
    'write-scope hits are counted and ranked before title similarity',
  )
  assert.equal(matches.some(match => match.id === 'five'), false, 'an unrelated record is never returned')
  assert.equal(matches[0]?.task, 'process-hygiene/02', 'each entry keeps its ticket/request id')
  assert.match(matches[0]?.conclusion ?? '', /\S/u, 'each entry keeps a one-line conclusion')
})

test('injection A is completely silent when nothing matches', () => {
  const records = [record({ id: 'one', files: ['src/a.ts'], conclusion: 'A previous failure.' })]
  const matches = rankExperienceRecords(records, { files: ['src/other.ts'], title: 'unrelated words' })
  assert.deepEqual(matches, [])
  assert.equal(renderExperienceHint(matches, 'zh'), '', 'zh prints nothing on a miss')
  assert.equal(renderExperienceHint(matches, 'en'), '', 'en prints nothing on a miss')
  assert.deepEqual(rankExperienceRecords(records, {}), [], 'a query with no key matches nothing')
})

test('injection A renders the ticket id, one-line conclusion and convertedTo in both languages', () => {
  const matches = rankExperienceRecords([
    record({
      id: 'one',
      task: 'process-hygiene/08',
      conclusion: 'Changing test/fixtures\n broke the existing host fixture.',
      files: ['test/fixtures/x.ts'],
      convertedTo: '写范围补全',
    }),
  ], { files: ['test/fixtures/x.ts'], title: '' })
  const zh = renderExperienceHint(matches, 'zh')
  assert.ok(zh.includes('这张票改的文件以前踩过（1 条）：'), zh)
  assert.ok(zh.includes('process-hygiene/08'), zh)
  assert.ok(zh.includes('Changing test/fixtures broke the existing host fixture.'), zh)
  assert.ok(zh.includes('已由「写范围补全」处理'), zh)
  const en = renderExperienceHint(matches, 'en')
  assert.ok(en.includes("This ticket's files were touched before (1 entry):"), en)
  assert.ok(en.includes('process-hygiene/08'), en)
  assert.ok(en.includes('fixed by "写范围补全"'), en)
})

test('injection A omits the fixed-by clause when convertedTo is absent', () => {
  const matches = rankExperienceRecords([
    record({ id: 'one', files: ['src/a.ts'], conclusion: 'Still open.' }),
  ], { files: ['src/a.ts'] })
  assert.equal(matches[0]?.convertedTo, undefined)
  const zh = renderExperienceHint(matches, 'zh')
  assert.equal(zh.includes('已由'), false)
  assert.equal(renderExperienceHint(matches, 'en').includes('fixed by'), false)
})

test('injection B summarizes the same file class with a cause breakdown and convertedTo', () => {
  const records: ExperienceRecord[] = [
    record({ id: 'one', files: ['src/race.ts'], cause: 'race', convertedTo: '验证期 HEAD 移动', createdAt: '2026-01-01T00:00:00.000Z' }),
    record({ id: 'two', files: ['src/race.ts'], cause: 'race', createdAt: '2026-01-02T00:00:00.000Z' }),
    record({ id: 'three', files: ['src/race.ts'], cause: 'code', createdAt: '2026-01-03T00:00:00.000Z' }),
    record({ id: 'four', files: ['src/unrelated.ts'], cause: 'race' }),
  ]
  const summary = summarizeExperience(records, { cause: 'race', files: ['src/race.ts'] })
  assert.deepEqual(summary, {
    total: 3,
    sameCause: 2,
    cause: 'race',
    convertedTo: '验证期 HEAD 移动',
  })
  assert.equal(
    renderExperienceSummary(summary, 'zh'),
    '同类历史 3 次，其中 2 次是竞态（已由「验证期 HEAD 移动」修复）',
  )
  const en = renderExperienceSummary(summary, 'en')
  assert.ok(en.includes('Same-class history 3 times'), en)
  assert.ok(en.includes('2 of them race'), en)
  assert.ok(en.includes('fixed by "验证期 HEAD 移动"'), en)
})

test('injection B omits the fixed-by clause and renders nothing without history in both languages', () => {
  const records: ExperienceRecord[] = [
    record({ id: 'one', files: ['src/race.ts'], cause: 'race' }),
    record({ id: 'two', files: ['src/race.ts'], cause: 'race' }),
    record({ id: 'three', files: ['src/race.ts'], cause: 'code' }),
  ]
  const summary = summarizeExperience(records, { cause: 'race', files: ['src/race.ts'] })
  assert.equal(renderExperienceSummary(summary, 'zh'), '同类历史 3 次，其中 2 次是竞态')
  const en = renderExperienceSummary(summary, 'en')
  assert.equal(en.includes('fixed by'), false)
  assert.equal(en.includes('Same-class history 3 times'), true)

  const empty = summarizeExperience(records, { cause: 'environment', files: ['src/other.ts'] })
  assert.equal(empty.total, 0)
  assert.equal(renderExperienceSummary(empty, 'zh'), '')
  assert.equal(renderExperienceSummary(empty, 'en'), '')
})

test('injection B counts the same normalized file set regardless of order and separators', () => {
  const records: ExperienceRecord[] = [
    record({ id: 'one', files: ['src/a.ts', 'src/b.ts'], cause: 'race' }),
  ]
  const summary = summarizeExperience(records, { cause: 'race', files: ['./src/b.ts', 'src/a.ts'] })
  assert.equal(summary.total, 1)
  assert.equal(summary.sameCause, 1)
})

test('a run stop reason maps to the cause injection B counts', () => {
  assert.equal(experienceCauseForRunStop('integration-blocked'), 'race')
  assert.equal(experienceCauseForRunStop('verification-superseded'), 'race')
  assert.equal(experienceCauseForRunStop('verification-failed'), 'code')
  assert.equal(experienceCauseForRunStop('dispatch-failed'), 'environment')
  assert.equal(experienceCauseForRunStop('integration-failed'), 'environment')
  assert.equal(experienceCauseForRunStop('integration-queue-stalled'), 'environment')
  assert.equal(experienceCauseForRunStop('completed'), '')
  assert.equal(experienceCauseForRunStop(undefined), '')
})

test('the best-effort read is bounded and a timeout rejects instead of hanging', async () => {
  assert.equal(await withExperienceTimeout(async () => 'ok', 50), 'ok')
  let late: ((value: string) => void) | undefined
  const hanging = new Promise<string>((resolve) => {
    late = resolve
  })
  await assert.rejects(
    withExperienceTimeout(() => hanging, 5),
    /experience lookup timed out after 5ms/u,
  )
  late?.('late value')
  await assert.rejects(
    withExperienceTimeout(async () => {
      throw new Error('ledger unreadable')
    }, 50),
    /ledger unreadable/u,
  )
})
