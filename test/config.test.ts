import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Config } from '../src/config.js'

const validate = Config as unknown as (value: unknown) => {
  worker: { maxConcurrent: number }
  git: { timeoutMs: number; concurrency: number }
}

describe('Config', () => {
  test('fills the official defaults', () => {
    assert.deepEqual(validate({}), {
      worker: { maxConcurrent: 3 },
      git: { timeoutMs: 120_000, concurrency: 4 },
    })
  })

  test('accepts explicit valid values', () => {
    assert.deepEqual(validate({
      worker: { maxConcurrent: 64 },
      git: { timeoutMs: 900_000, concurrency: 32 },
    }), {
      worker: { maxConcurrent: 64 },
      git: { timeoutMs: 900_000, concurrency: 32 },
    })
  })

  test('rejects invalid worker concurrency', () => {
    assert.throws(
      () => validate({ worker: { maxConcurrent: 0 } }),
      /worker\.maxConcurrent/,
    )
  })

  test('rejects invalid git limits', () => {
    assert.throws(
      () => validate({ git: { timeoutMs: 1_000, concurrency: 1 } }),
      /git\.timeoutMs/,
    )
    assert.throws(
      () => validate({ git: { timeoutMs: 120_000, concurrency: 33 } }),
      /git\.concurrency/,
    )
  })
})
