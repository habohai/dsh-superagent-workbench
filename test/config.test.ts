import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Config } from '../src/config.js'

const validate = Config as unknown as (value: unknown) => {
  worker: { maxConcurrent: number }
  git: { timeoutMs: number; concurrency: number }
  run: { heartbeatIntervalMs: number; heartbeatTimeoutMs: number }
}

describe('Config', () => {
  test('fills the official defaults', () => {
    assert.deepEqual(validate({}), {
      worker: { maxConcurrent: 3 },
      git: { timeoutMs: 120_000, concurrency: 4 },
      run: { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 30_000 },
    })
  })

  test('accepts explicit valid values', () => {
    assert.deepEqual(validate({
      worker: { maxConcurrent: 64 },
      git: { timeoutMs: 900_000, concurrency: 32 },
      run: { heartbeatIntervalMs: 5_000, heartbeatTimeoutMs: 15_000 },
    }), {
      worker: { maxConcurrent: 64 },
      git: { timeoutMs: 900_000, concurrency: 32 },
      run: { heartbeatIntervalMs: 5_000, heartbeatTimeoutMs: 15_000 },
    })
  })

  test('fills an omitted heartbeat value from its default', () => {
    assert.deepEqual(validate({ run: { heartbeatTimeoutMs: 20_000 } }).run,
      { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 20_000 })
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

  test('rejects invalid heartbeat settings', () => {
    assert.throws(
      () => validate({ run: { heartbeatIntervalMs: 0 } }),
      /run\.heartbeatIntervalMs/,
    )
    assert.throws(
      () => validate({ run: { heartbeatTimeoutMs: 0 } }),
      /run\.heartbeatTimeoutMs/,
    )
  })
})
