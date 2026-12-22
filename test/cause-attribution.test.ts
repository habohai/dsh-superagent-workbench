import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CauseAttributionError,
  REPAIR_CAUSES,
  aggregateCauseCounts,
  isRepairCause,
  normalizeCause,
  normalizeCauseFiles,
  readCause,
  readCauseFiles,
  recordsByFile,
} from '../src/cause-attribution.js'

test('the five legal causes and the empty value are accepted, every other value is rejected with the legal set', () => {
  for (const cause of REPAIR_CAUSES) {
    assert.equal(normalizeCause(cause), cause)
    assert.equal(isRepairCause(cause), true)
  }
  assert.equal(normalizeCause(undefined), '')
  assert.equal(normalizeCause(null), '')
  assert.equal(normalizeCause(''), '')
  assert.equal(normalizeCause('   '), '')
  assert.equal(normalizeCause(' code '), 'code', 'surrounding whitespace is not a different cause')
  assert.equal(isRepairCause(''), false, 'empty is legal input but not a category')

  assert.throws(
    () => normalizeCause('hardware'),
    (error: unknown) => {
      assert.ok(error instanceof CauseAttributionError)
      assert.match(error.message, /Unknown cause "hardware"/u)
      for (const cause of REPAIR_CAUSES) {
        assert.match(error.message, new RegExp(cause, 'u'), `the rejection names ${cause}`)
      }
      assert.match(error.message, /empty \(unclassified\)/u)
      return true
    },
  )
  assert.throws(() => normalizeCause(42), CauseAttributionError)
})

test('files is an array of non-empty single-line paths, may be empty, and de-duplicates', () => {
  assert.deepEqual(normalizeCauseFiles(undefined), [])
  assert.deepEqual(normalizeCauseFiles([]), [])
  assert.deepEqual(
    normalizeCauseFiles(['src/b.ts', ' src/a.ts ', 'src/b.ts']),
    ['src/b.ts', 'src/a.ts'],
  )
  assert.throws(() => normalizeCauseFiles('src/a.ts'), /files must be an array/u)
  assert.throws(() => normalizeCauseFiles(['src/a.ts', '  ']), /non-empty path strings/u)
  assert.throws(() => normalizeCauseFiles(['src/a.ts\nsrc/b.ts']), /single-line/u)
  assert.throws(() => normalizeCauseFiles([42]), CauseAttributionError)
})

test('reading degrades an illegal stored cause to unclassified without throwing', () => {
  assert.equal(readCause('code'), 'code')
  assert.equal(readCause(''), '')
  assert.equal(readCause(undefined), '')
  assert.equal(readCause('hardware'), '')
  assert.equal(readCause(7), '')
  assert.deepEqual(readCauseFiles(['src/a.ts', 7, '', 'src/a.ts']), ['src/a.ts'])
  assert.deepEqual(readCauseFiles('src/a.ts'), [])
})

test('aggregation groups by cause and an empty cause is excluded from every category count', () => {
  const records = [
    { cause: 'environment', files: ['src/one.ts'] },
    { cause: 'definition', files: ['src/two.ts'] },
    { cause: 'code', files: ['src/one.ts', 'src/three.ts'] },
    { cause: 'race', files: [] },
    { cause: 'other', files: ['src/four.ts'] },
    { cause: '', files: ['src/one.ts'] },
    { files: ['src/one.ts'] },
    { cause: 'hardware', files: ['src/one.ts'] },
  ]
  const aggregation = aggregateCauseCounts(records)
  assert.equal(aggregation.total, 5, 'only the five classified records are counted')
  assert.deepEqual(aggregation.counts, {
    environment: 1,
    definition: 1,
    code: 1,
    race: 1,
    other: 1,
  })
  assert.equal(Object.hasOwn(aggregation.counts, ''), false, 'unclassified is not a category')
  assert.equal(Object.values(aggregation.counts).reduce((sum, count) => sum + (count ?? 0), 0), 5)

  const onlyUnclassified = aggregateCauseCounts([{ cause: '' }, {}])
  assert.deepEqual(onlyUnclassified, { total: 0, counts: {} })
})

test('aggregation honours a files filter (at least one matching path) and an empty filter is no filter', () => {
  const records = [
    { cause: 'environment', files: ['src/one.ts'] },
    { cause: 'code', files: ['src/one.ts', 'src/three.ts'] },
    { cause: 'race', files: ['src/two.ts'] },
    { cause: 'other', files: [] },
  ]
  assert.deepEqual(aggregateCauseCounts(records, { files: ['src/one.ts'] }), {
    total: 2,
    counts: { environment: 1, code: 1 },
  })
  assert.deepEqual(aggregateCauseCounts(records, { files: ['src/two.ts'] }), {
    total: 1,
    counts: { race: 1 },
  })
  assert.deepEqual(aggregateCauseCounts(records, { files: ['src/missing.ts'] }), {
    total: 0,
    counts: {},
  })
  assert.equal(aggregateCauseCounts(records, { files: [] }).total, 4, 'an empty filter matches everything')
  assert.equal(aggregateCauseCounts(records, { files: ['src/one.ts'], workspace: '/other' }).total, 0)
  assert.equal(
    aggregateCauseCounts(
      records.map(record => ({ ...record, workspace: '/ws' })),
      { files: ['src/one.ts'], workspace: '/ws' },
    ).total,
    2,
  )
})

test('records are lookup-able by exact path after separator normalisation', () => {
  const records = [
    { id: 'one', files: ['src/a.ts', 'test/a.test.ts'] },
    { id: 'two', files: ['src/b.ts'] },
    { id: 'three', files: ['src/a.ts'] },
    { id: 'four', files: [] },
  ]
  assert.deepEqual(recordsByFile(records, 'src/a.ts').map(record => record.id), ['one', 'three'])
  assert.deepEqual(recordsByFile(records, './src/a.ts').map(record => record.id), ['one', 'three'])
  assert.deepEqual(recordsByFile(records, 'src\\a.ts').map(record => record.id), ['one', 'three'])
  assert.deepEqual(recordsByFile(records, 'src/a.ts/').map(record => record.id), ['one', 'three'])
  assert.deepEqual(recordsByFile(records, 'src/c.ts'), [])
  assert.deepEqual(recordsByFile(records, '   '), [])
})
