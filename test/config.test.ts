import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Config } from '../src/config.js'

const validate = Config as unknown as (value: unknown) => {
  worker: { maxConcurrent: number; globalMaxConcurrent: number }
  git: { timeoutMs: number; concurrency: number }
  run: { heartbeatIntervalMs: number; heartbeatTimeoutMs: number }
  verify: { timing: string; repos: Record<string, { command: string; timeoutMs: number }> }
}

describe('Config', () => {
  test('fills the official defaults', () => {
    assert.deepEqual(validate({}), {
      worker: { maxConcurrent: 3, globalMaxConcurrent: 6 },
      git: { timeoutMs: 120_000, concurrency: 4 },
      run: { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 30_000 },
      verify: { timing: 'each', repos: {} },
    })
  })

  test('accepts explicit valid values', () => {
    assert.deepEqual(validate({
      worker: { maxConcurrent: 64, globalMaxConcurrent: 12 },
      git: { timeoutMs: 900_000, concurrency: 32 },
      run: { heartbeatIntervalMs: 5_000, heartbeatTimeoutMs: 15_000 },
    }), {
      worker: { maxConcurrent: 64, globalMaxConcurrent: 12 },
      git: { timeoutMs: 900_000, concurrency: 32 },
      run: { heartbeatIntervalMs: 5_000, heartbeatTimeoutMs: 15_000 },
      verify: { timing: 'each', repos: {} },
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

  test('defaults the global Worker cap to 6 and accepts an explicit cap', () => {
    assert.equal(validate({}).worker.globalMaxConcurrent, 6)
    assert.equal(validate({ worker: { maxConcurrent: 2 } }).worker.globalMaxConcurrent, 6)
    assert.equal(validate({ worker: { maxConcurrent: 2, globalMaxConcurrent: 10 } }).worker.globalMaxConcurrent, 10)
  })

  test('rejects an invalid global Worker cap', () => {
    assert.throws(
      () => validate({ worker: { globalMaxConcurrent: 0 } }),
      /worker\.globalMaxConcurrent/,
    )
    assert.throws(
      () => validate({ worker: { globalMaxConcurrent: 1.5 } }),
      /worker\.globalMaxConcurrent/,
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

  test('accepts a per-repository verification mapping and closeout timing', () => {
    assert.deepEqual(validate({
      verify: {
        timing: 'closeout',
        repos: {
          'repo-a': { command: 'pnpm check', timeoutMs: 600_000 },
          'repo-b': { command: 'pnpm test', timeoutMs: 60_000 },
        },
      },
    }).verify, {
      timing: 'closeout',
      repos: {
        'repo-a': { command: 'pnpm check', timeoutMs: 600_000 },
        'repo-b': { command: 'pnpm test', timeoutMs: 60_000 },
      },
    })
  })

  test('fills the verification timeout and leaves unconfigured repositories absent', () => {
    assert.deepEqual(validate({ verify: { repos: { 'repo-a': { command: 'pnpm check' } } } }).verify, {
      timing: 'each',
      repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 600_000 } },
    })
  })

  test('rejects an invalid verification timing or timeout', () => {
    assert.throws(
      () => validate({ verify: { timing: 'sometimes' } }),
      /verify\.timing/,
    )
    assert.throws(
      () => validate({ verify: { repos: { 'repo-a': { command: 'pnpm check', timeoutMs: 0 } } } }),
      /verify\.repos/,
    )
  })
})
