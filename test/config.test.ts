import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Config, DEFAULT_NOTIFY_CONFIG, DEFAULT_NOTIFY_SETTINGS } from '../src/config.js'
import type { QuietHoursAllowValue } from '../src/config.js'
import { normalizeQuietHoursConfig } from '../src/notification-quiet-hours.js'

const validate = Config as unknown as (value: unknown) => {
  worker: { maxConcurrent: number; globalMaxConcurrent: number; timeoutMs: number }
  git: { timeoutMs: number; concurrency: number }
  run: { heartbeatIntervalMs: number; heartbeatTimeoutMs: number; outputTailLines: number }
  verify: { timing: string; repos: Record<string, { command: string; timeoutMs: number }> }
  notify: {
    coalesce: { windowMs: number; maxEvents: number }
    bucket: { capacity: number; refillMs: number }
    quietHours: {
      enabled: boolean
      start: string
      end: string
      allow: QuietHoursAllowValue[]
      digestAt?: string
      timeZone: string
      perChat: Record<string, { enabled?: boolean; start?: string; end?: string; allow?: QuietHoursAllowValue[] }>
    }
    larkCli: { transport: string; command: string; profile: string; chatAllowlist: string[]; cardCallbacks: boolean }
  }
  rtk: { enabled: boolean }
}

describe('Config', () => {
  test('fills the official defaults', () => {
    assert.deepEqual(validate({}), {
      worker: { maxConcurrent: 3, globalMaxConcurrent: 6, timeoutMs: 1_800_000 },
      git: { timeoutMs: 120_000, concurrency: 4 },
      run: { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 30_000, outputTailLines: 20 },
      verify: { timing: 'each', repos: {} },
      notify: DEFAULT_NOTIFY_SETTINGS,
      rtk: { enabled: true },
    })
  })

  test('enables the rtk BASH_ENV hook by default', () => {
    assert.equal(validate({}).rtk.enabled, true)
    assert.equal(validate({ rtk: {} }).rtk.enabled, true)
  })

  test('accepts turning the rtk BASH_ENV hook off', () => {
    assert.equal(validate({ rtk: { enabled: false } }).rtk.enabled, false)
  })

  test('rejects a non-boolean rtk BASH_ENV switch', () => {
    assert.throws(
      () => validate({ rtk: { enabled: 'no' } }),
      /rtk\.enabled/,
    )
  })

  test('accepts explicit valid values', () => {
    assert.deepEqual(validate({
      worker: { maxConcurrent: 64, globalMaxConcurrent: 12, timeoutMs: 1_800_000 },
      git: { timeoutMs: 900_000, concurrency: 32 },
      run: { heartbeatIntervalMs: 5_000, heartbeatTimeoutMs: 15_000, outputTailLines: 20 },
    }), {
      worker: { maxConcurrent: 64, globalMaxConcurrent: 12, timeoutMs: 1_800_000 },
      git: { timeoutMs: 900_000, concurrency: 32 },
      run: { heartbeatIntervalMs: 5_000, heartbeatTimeoutMs: 15_000, outputTailLines: 20 },
      verify: { timing: 'each', repos: {} },
      notify: DEFAULT_NOTIFY_SETTINGS,
      rtk: { enabled: true },
    })
  })

  test('fills an omitted heartbeat value from its default', () => {
    assert.deepEqual(validate({ run: { heartbeatTimeoutMs: 20_000 } }).run,
      { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 20_000, outputTailLines: 20 })
  })

  test('enables the Worker wall-clock watchdog by default and accepts an explicit timeout or 0 to disable it', () => {
    assert.equal(validate({}).worker.timeoutMs, 1_800_000)
    assert.equal(validate({ worker: { maxConcurrent: 2 } }).worker.timeoutMs, 1_800_000)
    assert.equal(validate({ worker: { timeoutMs: 250 } }).worker.timeoutMs, 250)
    assert.equal(validate({ worker: { timeoutMs: 0 } }).worker.timeoutMs, 0)
  })

  test('rejects an invalid Worker timeout', () => {
    assert.throws(() => validate({ worker: { timeoutMs: -1 } }), /worker\.timeoutMs/u)
    assert.throws(() => validate({ worker: { timeoutMs: 1.5 } }), /worker\.timeoutMs/u)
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

  test('accepts a configured verification output tail and rejects an unbounded one', () => {
    assert.equal(validate({ run: { outputTailLines: 5 } }).run.outputTailLines, 5)
    assert.equal(validate({ run: {} }).run.outputTailLines, 20)
    assert.throws(
      () => validate({ run: { outputTailLines: 0 } }),
      /run\.outputTailLines/,
    )
    assert.throws(
      () => validate({ run: { outputTailLines: 201 } }),
      /run\.outputTailLines/,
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

  test('defaults the coalescing window to ten minutes and the bucket to thirty per hour', () => {
    const notify = validate({}).notify
    assert.deepEqual(notify, DEFAULT_NOTIFY_SETTINGS)
    assert.equal(notify.coalesce.windowMs, 600_000)
    assert.equal(notify.coalesce.maxEvents, 10)
    assert.equal(notify.bucket.capacity, 30)
    assert.equal(notify.bucket.refillMs, 120_000)
  })

  test('defaults quiet hours to 22:00-08:00 Asia/Shanghai with nothing allowed through', () => {
    const quietHours = validate({}).notify.quietHours
    assert.deepEqual(quietHours, {
      enabled: true,
      start: '22:00',
      end: '08:00',
      allow: [],
      digestAt: '08:00',
      timeZone: 'Asia/Shanghai',
      perChat: {},
    }, 'no notification kind bypasses quiet hours by default')
  })

  test('accepts notification policy overrides and fills omitted values', () => {
    const notify = validate({
      notify: {
        coalesce: { windowMs: 60_000 },
        bucket: { capacity: 3 },
      },
    }).notify
    assert.deepEqual(notify, {
      coalesce: { windowMs: 60_000, maxEvents: 10 },
      bucket: { capacity: 3, refillMs: 120_000 },
      quietHours: DEFAULT_NOTIFY_CONFIG.quietHours,
      larkCli: DEFAULT_NOTIFY_SETTINGS.larkCli,
    })
  })

  test('accepts quiet-hours overrides and per-chat allow lists', () => {
    const quietHours = validate({
      notify: {
        quietHours: {
          start: '21:30',
          end: '07:15',
          allow: ['needs-human', 'failed'],
          digestAt: '07:15',
          timeZone: 'UTC',
          perChat: {
            oc_on_call: { enabled: false },
            oc_quiet: { start: '20:00', end: '09:00', allow: [] },
          },
        },
      },
    }).notify.quietHours
    assert.deepEqual(quietHours, {
      enabled: true,
      start: '21:30',
      end: '07:15',
      allow: ['needs-human', 'failed'],
      digestAt: '07:15',
      timeZone: 'UTC',
      perChat: {
        oc_on_call: { enabled: false },
        oc_quiet: { start: '20:00', end: '09:00', allow: [] },
      },
    })
  })

  test('derives the digest time from the quiet-hours end when digestAt is omitted', () => {
    const quietHours = validate({ notify: { quietHours: { end: '07:15' } } }).notify.quietHours
    assert.equal(quietHours.digestAt, undefined, 'the schema does not freeze a static digest time')
    assert.equal(normalizeQuietHoursConfig(quietHours).digestAt, '07:15')
  })

  test('accepts full event-kind spellings in the quiet-hours allow list, including lifecycle', () => {
    const quietHours = validate({
      notify: { quietHours: { allow: ['run.needs-human', 'batch.advanced', 'lifecycle', 'run.lifecycle'] } },
    }).notify.quietHours
    assert.deepEqual(quietHours.allow, ['run.needs-human', 'batch.advanced', 'lifecycle', 'run.lifecycle'])
  })

  test('rejects an invalid notification window, buffer cap or bucket capacity', () => {
    assert.throws(() => validate({ notify: { coalesce: { windowMs: 0 } } }), /notify\.coalesce\.windowMs/u)
    assert.throws(() => validate({ notify: { coalesce: { maxEvents: 0 } } }), /notify\.coalesce\.maxEvents/u)
    assert.throws(() => validate({ notify: { bucket: { capacity: 0 } } }), /notify\.bucket\.capacity/u)
    assert.throws(() => validate({ notify: { bucket: { refillMs: 10 } } }), /notify\.bucket\.refillMs/u)
  })

  test('defaults notifications to the lark-cli transport with a fail-closed allowlist', () => {
    const larkCli = validate({}).notify.larkCli
    assert.deepEqual(larkCli, {
      transport: 'lark-cli',
      command: 'lark-cli',
      profile: '',
      chatAllowlist: [],
      cardCallbacks: false,
    })
    assert.deepEqual(DEFAULT_NOTIFY_SETTINGS.larkCli, larkCli)
  })

  test('accepts the explicit tool transport, an absolute command, a profile and an allowlist', () => {
    const larkCli = validate({
      notify: {
        larkCli: {
          transport: 'tool',
          command: '/opt/homebrew/bin/lark-cli',
          profile: 'superagent',
          chatAllowlist: ['oc_f6adabfa6ceb99aaffb23e6c8f4fd8b3', 'oc_second'],
          cardCallbacks: true,
        },
      },
    }).notify.larkCli
    assert.deepEqual(larkCli, {
      transport: 'tool',
      command: '/opt/homebrew/bin/lark-cli',
      profile: 'superagent',
      chatAllowlist: ['oc_f6adabfa6ceb99aaffb23e6c8f4fd8b3', 'oc_second'],
      cardCallbacks: true,
    })
  })

  test('fills omitted lark-cli values from their defaults', () => {
    assert.deepEqual(validate({ notify: { larkCli: { transport: 'tool' } } }).notify.larkCli, {
      transport: 'tool',
      command: 'lark-cli',
      profile: '',
      chatAllowlist: [],
      cardCallbacks: false,
    })
    assert.equal(validate({ notify: { larkCli: { command: '/usr/local/bin/lark-cli' } } }).notify.larkCli.transport, 'lark-cli')
  })

  test('rejects an unknown transport or a non-string allowlist entry', () => {
    assert.throws(
      () => validate({ notify: { larkCli: { transport: 'webhook' } } }),
      /notify\.larkCli\.transport/u,
    )
    assert.throws(
      () => validate({ notify: { larkCli: { chatAllowlist: [42] } } }),
      /notify\.larkCli\.chatAllowlist/u,
    )
  })

  test('cardCallbacks is an explicit boolean, default off', () => {
    assert.equal(validate({}).notify.larkCli.cardCallbacks, false)
    assert.equal(validate({ notify: { larkCli: { cardCallbacks: true } } }).notify.larkCli.cardCallbacks, true)
    assert.throws(
      () => validate({ notify: { larkCli: { cardCallbacks: 'yes' } } }),
      /notify\.larkCli\.cardCallbacks/u,
    )
  })

  test('rejects an invalid quiet-hours clock, allow value or time zone', () => {
    assert.throws(
      () => validate({ notify: { quietHours: { start: '25:00' } } }),
      /notify\.quietHours\.start/u,
    )
    assert.throws(
      () => validate({ notify: { quietHours: { digestAt: '8:0' } } }),
      /notify\.quietHours\.digestAt/u,
    )
    assert.throws(
      () => validate({ notify: { quietHours: { allow: ['everything'] } } }),
      /notify\.quietHours\.allow/u,
    )
    assert.throws(
      () => validate({ notify: { quietHours: { timeZone: 'not a zone!' } } }),
      /notify\.quietHours\.timeZone/u,
    )
    assert.throws(
      () => validate({ notify: { quietHours: { perChat: { oc: { start: '22:60' } } } } }),
      /notify\.quietHours\.perChat/u,
    )
  })
})
