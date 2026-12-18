import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { FiberState } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  canonicalTimeZone,
  configuredTimeContextZone,
  currentTurnClientTimeZones,
  formatDisplayTime,
  resolveDisplayZone,
  resolveTimeDisplay,
} from '../src/time-display.js'
import type { SessionEventLike } from '../src/time-display.js'

const EVENT_TIME = '2026-12-17T12:40:38.804Z'
const root = new URL('../../', import.meta.url)

/** A user/message event carrying the optional browser zone source. */
function userMessage(zone?: string, kind = 'user'): SessionEventLike {
  return {
    type: 'user/message',
    data: {
      role: 'user',
      content: [{ type: 'text', text: 'status' }],
      source: { kind, ...(zone === undefined ? {} : { clientTimeZone: zone }) },
    },
  }
}

/** A fake Host context with only the two surfaces the display resolver reads. */
function fakeContext(
  events: readonly SessionEventLike[],
  entries: readonly unknown[] = [],
): Context {
  return {
    sessionQuery: {
      readSession: async () => ({ events }),
    },
    get: (name: string) => name === 'loader' ? { entries: () => entries } : undefined,
  } as unknown as Context
}

const ACTIVE_TIME_CONTEXT = {
  options: { name: '@deepseek-ai/dsh-time-context', config: { timeZone: 'America/New_York' } },
  fiber: { state: FiberState.ACTIVE, effectiveConfig: { timeZone: 'America/New_York' } },
}

test('the current turn clientTimeZone wins over the configured and process zones', () => {
  assert.equal(resolveDisplayZone({
    currentTurnClientTimeZones: ['Asia/Tokyo'],
    configuredTimeZone: 'America/New_York',
    processTimeZone: 'Europe/Berlin',
  }), 'Asia/Tokyo')
})

test('a missing clientTimeZone falls back to the time-context configured zone', () => {
  assert.equal(resolveDisplayZone({
    currentTurnClientTimeZones: [],
    configuredTimeZone: 'America/New_York',
    processTimeZone: 'Europe/Berlin',
  }), 'America/New_York')
  assert.equal(resolveDisplayZone({
    configuredTimeZone: 'America/New_York',
    processTimeZone: 'Europe/Berlin',
  }), 'America/New_York')
})

test('a missing client and configured zone falls back to the process zone', () => {
  assert.equal(resolveDisplayZone({
    currentTurnClientTimeZones: [],
    processTimeZone: 'Europe/Berlin',
  }), 'Europe/Berlin')
  assert.equal(resolveDisplayZone({
    currentTurnClientTimeZones: [],
    configuredTimeZone: 'not a zone',
    processTimeZone: 'Europe/Berlin',
  }), 'Europe/Berlin')
  assert.equal(
    resolveDisplayZone({ currentTurnClientTimeZones: ['invalid/zone'] }),
    new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone,
  )
})

test('mixed clientTimeZone values fall back to the configured zone, then the process zone', () => {
  assert.equal(resolveDisplayZone({
    currentTurnClientTimeZones: ['Asia/Tokyo', 'Europe/Berlin'],
    configuredTimeZone: 'America/New_York',
    processTimeZone: 'Europe/Berlin',
  }), 'America/New_York')
  assert.equal(resolveDisplayZone({
    currentTurnClientTimeZones: ['Asia/Tokyo', 'Europe/Berlin'],
    processTimeZone: 'Europe/Berlin',
  }), 'Europe/Berlin')
})

test('the same client zone reported twice is not a mixed turn', () => {
  assert.equal(resolveDisplayZone({
    currentTurnClientTimeZones: ['Asia/Tokyo', 'Asia/Tokyo'],
    configuredTimeZone: 'America/New_York',
  }), 'Asia/Tokyo')
})

test('an invalid clientTimeZone falls back to the configured zone, then the process zone', () => {
  assert.equal(resolveDisplayZone({
    currentTurnClientTimeZones: ['Not/AZone'],
    configuredTimeZone: 'America/New_York',
    processTimeZone: 'Europe/Berlin',
  }), 'America/New_York')
  assert.equal(resolveDisplayZone({
    currentTurnClientTimeZones: ['+08:00'],
    processTimeZone: 'Europe/Berlin',
  }), 'Europe/Berlin')
  assert.equal(resolveDisplayZone({
    currentTurnClientTimeZones: ['Asia/Tokyo', 'Not/AZone'],
    processTimeZone: 'Europe/Berlin',
  }), 'Europe/Berlin')
})

test('only UTC or an IANA Area/Location name is a valid canonical zone', () => {
  assert.equal(canonicalTimeZone('UTC'), 'UTC')
  assert.equal(canonicalTimeZone('Asia/Shanghai'), 'Asia/Shanghai')
  assert.equal(canonicalTimeZone(' Asia/Shanghai'), undefined)
  assert.equal(canonicalTimeZone('utc'), undefined)
  assert.equal(canonicalTimeZone('+08:00'), undefined)
  assert.equal(canonicalTimeZone(8), undefined)
  assert.equal(canonicalTimeZone(undefined), undefined)
})

test('currentTurnClientTimeZones reads only user sources after the latest turn/start', () => {
  const events: SessionEventLike[] = [
    { type: 'turn/start', data: { turn: 1 } },
    userMessage('Europe/Berlin'),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    userMessage('Asia/Tokyo'),
    userMessage(undefined),
    userMessage('America/New_York', 'time-context'),
    { type: 'step/start', data: { turn: 2, step: 1 } },
  ]
  assert.deepEqual(currentTurnClientTimeZones(events), ['Asia/Tokyo'])
})

test('currentTurnClientTimeZones keeps multiple reports in the current turn for mixed fallback', () => {
  assert.deepEqual(currentTurnClientTimeZones([
    { type: 'turn/start', data: { turn: 1 } },
    userMessage('Asia/Tokyo'),
    userMessage('Europe/Berlin'),
  ]), ['Asia/Tokyo', 'Europe/Berlin'])
  assert.deepEqual(currentTurnClientTimeZones([userMessage('Asia/Tokyo')]), [])
  assert.deepEqual(currentTurnClientTimeZones([]), [])
})

test('formatDisplayTime carries the numeric offset and IANA zone name', () => {
  assert.equal(
    formatDisplayTime(EVENT_TIME, 'Asia/Shanghai'),
    '2026-12-17 20:40:38 +08:00 (Asia/Shanghai)',
  )
  assert.equal(
    formatDisplayTime(EVENT_TIME, 'America/New_York'),
    '2026-12-17 07:40:38 -05:00 (America/New_York)',
  )
  assert.equal(
    formatDisplayTime(EVENT_TIME, 'UTC'),
    '2026-12-17 12:40:38 +00:00 (UTC)',
  )
  assert.equal(
    formatDisplayTime('2026-07-01T12:00:00.000Z', 'America/New_York'),
    '2026-07-01 08:00:00 -04:00 (America/New_York)',
  )
  assert.equal(formatDisplayTime('not-a-timestamp', 'Asia/Shanghai'), 'not-a-timestamp')
})

test('the source contains no hardcoded numeric offset', async () => {
  for (const file of ['src/time-display.ts', 'src/workspace-run/orchestrator.ts']) {
    const source = await readFile(new URL(file, root), 'utf8')
    assert.equal(/[+-]\d{2}:\d{2}(?!\d)/u.test(source), false, file)
    assert.equal(/GMT[+-]\d/u.test(source), false, file)
    if (file === 'src/time-display.ts') assert.equal(source.includes('Asia/Shanghai'), false)
  }
})

test('superagent_run message times all go through the resolved display formatter', async () => {
  const source = await readFile(new URL('src/workspace-run/orchestrator.ts', root), 'utf8')
  assert.equal(source.includes('last heartbeat: ${record.heartbeatAt'), false)
  for (const field of ['heartbeatAt', 'startedAt', 'updatedAt', 'stoppedAt']) {
    assert.ok(source.includes(`display.format(record.${field})`), field)
  }
})

test('the time-context config is read from the active public loader entry', () => {
  assert.equal(configuredTimeContextZone(fakeContext([], [ACTIVE_TIME_CONTEXT])), 'America/New_York')
})

test('an inactive or unrelated loader entry is not the time-context config', () => {
  const failed = {
    options: { name: '@deepseek-ai/dsh-time-context', config: { timeZone: 'Asia/Tokyo' } },
    fiber: { state: FiberState.FAILED, effectiveConfig: { timeZone: 'Asia/Tokyo' } },
  }
  const unrelated = {
    options: { name: '@deepseek-ai/other-plugin' },
    fiber: { state: FiberState.ACTIVE, effectiveConfig: { timeZone: 'Europe/Berlin' } },
  }
  assert.equal(configuredTimeContextZone(fakeContext([], [failed, unrelated])), undefined)
})

test('resolveTimeDisplay uses the current turn zone when present', async () => {
  const ctx = fakeContext(
    [{ type: 'turn/start', data: { turn: 1 } }, userMessage('Asia/Tokyo')],
    [ACTIVE_TIME_CONTEXT],
  )
  const display = await resolveTimeDisplay(ctx, { id: 'session-1' } as Agent)
  assert.equal(display.timeZone, 'Asia/Tokyo')
  assert.equal(display.format(EVENT_TIME), '2026-12-17 21:40:38 +09:00 (Asia/Tokyo)')
})

test('resolveTimeDisplay falls back to the configured zone then the process zone', async () => {
  const configured = await resolveTimeDisplay(
    fakeContext([{ type: 'turn/start', data: { turn: 1 } }, userMessage(undefined)], [ACTIVE_TIME_CONTEXT]),
    { id: 'session-1' } as Agent,
  )
  assert.equal(configured.timeZone, 'America/New_York')
  assert.equal(configured.format(EVENT_TIME), '2026-12-17 07:40:38 -05:00 (America/New_York)')

  const process = await resolveTimeDisplay(fakeContext([]), { id: 'session-1' } as Agent)
  assert.equal(process.timeZone, new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone)
})

test('a session read failure falls back without breaking status display', async () => {
  const ctx = {
    sessionQuery: { readSession: async () => { throw new Error('unreadable') } },
    get: () => undefined,
  } as unknown as Context
  const display = await resolveTimeDisplay(ctx, { id: 'session-1' } as Agent)
  assert.equal(display.timeZone, new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone)
})
