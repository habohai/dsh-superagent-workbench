import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseWorkspaceCommandInput } from '../src/command.js'
import {
  CONTROLLER_FEISHU_BINDING_VERSION,
  ControllerFeishuBindingError,
  ControllerFeishuBindingStore,
  initializeControllerFeishuBinding,
} from '../src/controller-feishu-binding.js'
import {
  DEFAULT_NOTIFY_QUIET_HOURS_SETTINGS,
  QuietHoursSettingsError,
  applyQuietHoursSettings,
  normalizeQuietHoursConfig,
} from '../src/notification-quiet-hours.js'
import type {
  NotifySubprocessHandle,
  NotifySubprocessRuntime,
  NotifySubprocessSpawnSpec,
} from '../src/notification-lark.js'
import { NotificationQuietHoursStore } from '../src/notification-store.js'
import { NOTIFY_POLICY_SERVICE_NAME } from '../src/notification-policy.js'
import type { NotificationPolicyTickResult } from '../src/notification-policy.js'
import { createHostSettingsOperations, createPluginSettingsOperations } from '../src/settings-operations.js'
import type { PluginSettingsOperations, PluginSettingsOperationsOptions } from '../src/settings-operations.js'

const PROFILE = 'free-bot'
const BOT = 'ou_dedicated_bot'
const OTHER_BOT = 'ou_other_bot'
const CHAT = 'oc_owner_p2p'
const SECOND_CHAT = 'oc_second_p2p'
const NOW = '2026-12-30T01:02:03.000Z'

interface FakeReply {
  stdout?: string
  stderr?: string
  exitCode?: number
}

/** A minimal fake of the Host subprocess service's spawn shape. */
class FakeSubprocess implements NotifySubprocessRuntime {
  readonly spawns: NotifySubprocessSpawnSpec[] = []

  constructor(private readonly reply: (argv: readonly string[]) => FakeReply = () => ({})) {}

  spawn(spec: NotifySubprocessSpawnSpec): NotifySubprocessHandle {
    this.spawns.push(spec)
    const answer = this.reply(spec.argv)
    const stdout = answer.stdout ?? ''
    const stderr = answer.stderr ?? ''
    return {
      collected: {
        stdout: { readFrom: (offset: number) => ({ text: stdout.slice(offset) }) },
        stderr: { readFrom: (offset: number) => ({ text: stderr.slice(offset) }) },
      },
      done: Promise.resolve({ exitCode: answer.exitCode ?? 0, signal: null }),
      terminate: () => undefined,
    }
  }
}

function p2pChat(chatId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chat_id: chatId,
    chat_mode: 'p2p',
    chat_status: 'normal',
    name: 'Dedicated bot',
    p2p_target_type: 'bot',
    p2p_target_id: BOT,
    owner_id: 'ou_owner',
    owner_id_type: 'open_id',
    ...overrides,
  }
}

function discoverySubprocess(chats: readonly unknown[] = [p2pChat(CHAT)], botOpenId = BOT): FakeSubprocess {
  return new FakeSubprocess((argv) => {
    if (argv.includes('/open-apis/bot/v3/info')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          identity: 'bot',
          data: { open_id: botOpenId, app_name: 'Dedicated Bot' },
        }),
      }
    }
    if (argv.includes('+chat-list')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          identity: 'user',
          data: { chats, has_more: false, page_token: '' },
        }),
      }
    }
    assert.fail(`unexpected lark-cli argv: ${argv.join(' ')}`)
  })
}

interface TempStores {
  root: string
  quietFile: string
  bindingFile: string
}

async function tempStores(): Promise<TempStores> {
  const root = await mkdtemp(join(tmpdir(), 'superagent-settings-operations-'))
  return {
    root,
    quietFile: join(root, 'data', 'notification-quiet-hours.json'),
    bindingFile: join(root, 'data', 'controller-feishu-binding.json'),
  }
}

/** Build the settings operations with no caller Session of any kind. */
function settingsOperations(
  stores: TempStores,
  subprocess: NotifySubprocessRuntime | undefined,
  overrides: Partial<PluginSettingsOperationsOptions> = {},
): PluginSettingsOperations {
  return createPluginSettingsOperations({
    quietHoursStore: new NotificationQuietHoursStore(stores.quietFile),
    bindingStore: new ControllerFeishuBindingStore(stores.bindingFile),
    profile: PROFILE,
    command: 'lark-cli-test',
    now: () => NOW,
    controllerSessionId: 'controller-1',
    ...(subprocess === undefined ? {} : { subprocess }),
    ...overrides,
  })
}

function isBindingError(code: string): (error: unknown) => boolean {
  return error => error instanceof ControllerFeishuBindingError && error.code === code
}

async function readBytes(file: string): Promise<string> {
  return await readFile(file, 'utf8')
}

/* ------------------------------------------------------------------ */
/* Quiet hours                                                         */
/* ------------------------------------------------------------------ */

test('quiet hours read the existing defaults, save enabled/start/end and keep the file across a restart', async () => {
  const stores = await tempStores()
  try {
    const ops = settingsOperations(stores, discoverySubprocess())
    const initial = await ops.quietHours.read()
    assert.equal(initial.action, 'quiet-hours')
    assert.deepEqual(initial.settings, { ...DEFAULT_NOTIFY_QUIET_HOURS_SETTINGS })
    assert.deepEqual(initial.settings, { enabled: true, start: '22:00', end: '08:00' })
    assert.equal(initial.digestAt, '08:00')
    assert.equal(initial.stored, false)
    assert.match(initial.message, /No quiet-hours setting has been saved/)
    await assert.rejects(() => readFile(stores.quietFile, 'utf8'), /ENOENT/,
      'reading never creates notification-quiet-hours.json')

    const saved = await ops.quietHours.save({ enabled: true, start: '02:00', end: '08:00' })
    assert.equal(saved.action, 'quiet-hours-set')
    assert.deepEqual(saved.settings, { enabled: true, start: '02:00', end: '08:00' })
    assert.equal(saved.digestAt, '08:00')
    assert.equal(saved.stored, true)
    assert.match(saved.message, /Quiet hours saved: enabled, 02:00–08:00/)

    const onDisk = JSON.parse(await readBytes(stores.quietFile)) as unknown
    assert.deepEqual(onDisk, { enabled: true, start: '02:00', end: '08:00' },
      'only the three existing writable fields are persisted')

    // A fresh store + operations instance is a Host restart: the value stays.
    const restarted = settingsOperations(stores, discoverySubprocess())
    const readAfterRestart = await restarted.quietHours.read()
    assert.equal(readAfterRestart.stored, true)
    assert.deepEqual(readAfterRestart.settings, saved.settings)
    assert.equal(readAfterRestart.digestAt, '08:00')
    assert.deepEqual(
      await new NotificationQuietHoursStore(stores.quietFile).read(),
      saved.settings,
      'the notification policy reads the exact same file and setting',
    )
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('an existing notification-quiet-hours.json and its current value are preserved until a save', async () => {
  const stores = await tempStores()
  try {
    const existing = { enabled: true, start: '02:00', end: '08:00' }
    await mkdir(join(stores.root, 'data'), { recursive: true })
    const raw = `${JSON.stringify(existing, null, 2)}\n`
    await writeFile(stores.quietFile, raw, 'utf8')

    const ops = settingsOperations(stores, discoverySubprocess())
    const read = await ops.quietHours.read()
    assert.equal(read.stored, true)
    assert.deepEqual(read.settings, existing, 'the current 02:00–08:00 value is kept, not reset to defaults')
    assert.equal(read.digestAt, '08:00')
    assert.equal(await readBytes(stores.quietFile), raw, 'reading leaves the existing file byte-for-byte intact')

    await ops.quietHours.save({ enabled: false, start: '23:30', end: '06:15' })
    assert.deepEqual(JSON.parse(await readBytes(stores.quietFile)), {
      enabled: false,
      start: '23:30',
      end: '06:15',
    })
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('quiet-hours validation rejects invalid times and equal start/end without changing the saved value', async () => {
  const stores = await tempStores()
  try {
    const ops = settingsOperations(stores, discoverySubprocess())
    await ops.quietHours.save({ enabled: true, start: '02:00', end: '08:00' })
    const before = await readBytes(stores.quietFile)

    for (const input of [
      { enabled: true, start: '25:00', end: '08:00' },
      { enabled: true, start: '02:00', end: '08:60' },
      { enabled: true, start: '2am', end: '08:00' },
      { enabled: 'yes', start: '02:00', end: '08:00' },
    ]) {
      await assert.rejects(
        () => ops.quietHours.save(input as never),
        (error: unknown) => error instanceof QuietHoursSettingsError && error.code === 'notify-quiet-hours-invalid',
      )
    }

    await assert.rejects(
      () => ops.quietHours.save({ enabled: true, start: '08:00', end: '08:00' }),
      (error: unknown) => error instanceof QuietHoursSettingsError
        && /both 08:00/.test(error.message)
        && /choose two different times/.test(error.message),
    )
    await assert.rejects(
      // One-digit hours are canonicalized before the equality check.
      () => ops.quietHours.save({ enabled: true, start: '8:00', end: '08:00' }),
      (error: unknown) => error instanceof QuietHoursSettingsError && /both 08:00/.test(error.message),
    )

    assert.equal(await readBytes(stores.quietFile), before, 'a refused save leaves the file untouched')
    assert.deepEqual((await ops.quietHours.read()).settings, { enabled: true, start: '02:00', end: '08:00' })
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('quiet hours accept cross-midnight and same-day windows, canonicalize HH:MM and keep digestAt following end', async () => {
  const stores = await tempStores()
  try {
    const ops = settingsOperations(stores, discoverySubprocess())

    const crossing = await ops.quietHours.save({ enabled: true, start: '22:30', end: '6:30' })
    assert.deepEqual(crossing.settings, { enabled: true, start: '22:30', end: '06:30' })
    assert.equal(crossing.digestAt, '06:30')

    const sameDay = await ops.quietHours.save({ enabled: true, start: '09:00', end: '17:45' })
    assert.deepEqual(sameDay.settings, { enabled: true, start: '09:00', end: '17:45' })
    assert.equal(sameDay.digestAt, '17:45')

    // The existing overlay semantics stay unchanged: only enabled/start/end are
    // replaced, digestAt follows end and Config's allow/timeZone/perChat remain.
    const config = normalizeQuietHoursConfig({
      enabled: true,
      start: '23:00',
      end: '07:00',
      allow: ['needs-human'],
      timeZone: 'UTC',
      perChat: { oc_other: { enabled: false } },
    })
    const overlaid = applyQuietHoursSettings(config, crossing.settings)
    assert.equal(overlaid.enabled, true)
    assert.equal(overlaid.start, '22:30')
    assert.equal(overlaid.end, '06:30')
    assert.equal(overlaid.digestAt, '06:30')
    assert.deepEqual(overlaid.allow, config.allow)
    assert.equal(overlaid.timeZone, 'UTC')
    assert.deepEqual(overlaid.perChat, config.perChat)

    const reloaded = await settingsOperations(stores, discoverySubprocess()).quietHours.read()
    assert.deepEqual(reloaded.settings, sameDay.settings)
    assert.equal(reloaded.digestAt, sameDay.settings.end)
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* superagent-settings/06: immediate recalculation after a save       */
/* ------------------------------------------------------------------ */

function recalculateBatches(count: number): NotificationPolicyTickResult['sent'] {
  return Array.from({ length: count }, () => ({})) as unknown as NotificationPolicyTickResult['sent']
}

function recalculateResult(overrides: Partial<NotificationPolicyTickResult> = {}): NotificationPolicyTickResult {
  return { now: NOW, sent: [], digests: [], pending: 0, buckets: {}, ...overrides }
}

test('quiet-hours save calls the running policy recalculate exactly once and returns the old command summary shape', async () => {
  const stores = await tempStores()
  try {
    let calls = 0
    let received: unknown[] | undefined
    const policy = {
      async recalculate(...args: unknown[]): Promise<NotificationPolicyTickResult> {
        calls += 1
        received = args
        // The policy reads the global file the save just wrote.
        assert.deepEqual(await new NotificationQuietHoursStore(stores.quietFile).read(), {
          enabled: true,
          start: '02:00',
          end: '08:00',
        }, 'recalculate runs after the setting was persisted')
        return recalculateResult({ sent: recalculateBatches(2), digests: recalculateBatches(1), pending: 4 })
      },
    }
    const ops = settingsOperations(stores, discoverySubprocess(), { notifyPolicy: () => policy })
    const saved = await ops.quietHours.save({ enabled: true, start: '02:00', end: '08:00' })
    assert.equal(calls, 1, 'recalculate is called exactly once per successful save')
    assert.deepEqual(received, [], 'the save calls recalculate with no arguments, like the old command')
    assert.equal(saved.action, 'quiet-hours-set')
    assert.equal(saved.stored, true)
    assert.deepEqual(saved.settings, { enabled: true, start: '02:00', end: '08:00' })
    assert.equal(saved.digestAt, '08:00')
    assert.deepEqual(saved.recalculated, { sent: 2, digests: 1, pending: 4 })
    assert.equal('error' in (saved.recalculated ?? {}), false, 'a successful recalculation carries no error')
    assert.match(saved.message, /Quiet hours saved: enabled, 02:00–08:00/)
    assert.match(saved.message, /held notifications were recalculated immediately/)
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('a recalculation error stays readable, does not throw or roll back and keeps the saved quiet hours', async () => {
  const stores = await tempStores()
  try {
    const reported = {
      async recalculate(): Promise<NotificationPolicyTickResult> {
        return recalculateResult({ pending: 2, error: 'lark-cli failed: the message was not accepted' })
      },
    }
    const ops = settingsOperations(stores, discoverySubprocess(), { notifyPolicy: () => reported })
    const saved = await ops.quietHours.save({ enabled: true, start: '23:00', end: '07:00' })
    assert.equal(saved.action, 'quiet-hours-set')
    assert.equal(saved.stored, true)
    assert.deepEqual(saved.settings, { enabled: true, start: '23:00', end: '07:00' })
    assert.equal(saved.digestAt, '07:00')
    assert.deepEqual(saved.recalculated, {
      sent: 0,
      digests: 0,
      pending: 2,
      error: 'lark-cli failed: the message was not accepted',
    }, 'the policy readable error is passed through with the same summary shape')
    assert.deepEqual(JSON.parse(await readBytes(stores.quietFile)), {
      enabled: true,
      start: '23:00',
      end: '07:00',
    }, 'the saved setting stays on disk after the recalculation error')
    const read = await ops.quietHours.read()
    assert.equal(read.stored, true)
    assert.deepEqual(read.settings, saved.settings, 'the saved setting is still what the page reads back')
    assert.match(read.message, /stored in the plugin data directory/)

    // Even a policy that throws instead of returning its readable error must
    // not make the save reject or lose the already-persisted setting.
    const throwing = {
      async recalculate(): Promise<NotificationPolicyTickResult> {
        throw new Error('notification policy queue unavailable')
      },
    }
    const afterThrow = settingsOperations(stores, discoverySubprocess(), { notifyPolicy: () => throwing })
    const savedAfterThrow = await afterThrow.quietHours.save({ enabled: false, start: '01:00', end: '05:00' })
    assert.equal(savedAfterThrow.stored, true)
    assert.deepEqual(savedAfterThrow.settings, { enabled: false, start: '01:00', end: '05:00' })
    assert.deepEqual(savedAfterThrow.recalculated, {
      sent: 0,
      digests: 0,
      pending: 0,
      error: 'notification policy queue unavailable',
    })
    assert.deepEqual(JSON.parse(await readBytes(stores.quietFile)), {
      enabled: false,
      start: '01:00',
      end: '05:00',
    }, 'the save after a throwing recalculation is persisted too')
    assert.deepEqual((await afterThrow.quietHours.read()).settings, savedAfterThrow.settings)
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('a failed validation neither writes the file nor looks up or calls the policy recalculation', async () => {
  const stores = await tempStores()
  try {
    let lookups = 0
    let recalculateCalls = 0
    const ops = settingsOperations(stores, discoverySubprocess(), {
      notifyPolicy: () => {
        lookups += 1
        return {
          async recalculate(): Promise<NotificationPolicyTickResult> {
            recalculateCalls += 1
            return recalculateResult({ pending: 1 })
          },
        }
      },
    })
    for (const input of [
      { enabled: true, start: '25:00', end: '08:00' },
      { enabled: true, start: '02:00', end: '8:99' },
      { enabled: true, start: '08:00', end: '08:00' },
      { enabled: 'yes', start: '02:00', end: '08:00' },
    ]) {
      await assert.rejects(
        () => ops.quietHours.save(input as never),
        (error: unknown) => error instanceof QuietHoursSettingsError && error.code === 'notify-quiet-hours-invalid',
      )
    }
    assert.equal(lookups, 0, 'the private reader never runs before validation succeeds')
    assert.equal(recalculateCalls, 0, 'a refused save never calls recalculate')
    await assert.rejects(() => readFile(stores.quietFile, 'utf8'), /ENOENT/,
      'a refused save writes no quiet-hours file')
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('a missing policy or one without recalculate keeps the save successful and omits recalculated; the Host service is looked up lazily on every save', async () => {
  const stores = await tempStores()
  const previousHome = process.env.DSH_HOME
  try {
    // No notifyPolicy option at all (the pre-06 call shape): save still works.
    const withoutOption = settingsOperations(stores, discoverySubprocess())
    const plain = await withoutOption.quietHours.save({ enabled: true, start: '02:00', end: '08:00' })
    assert.equal(plain.stored, true)
    assert.equal('recalculated' in plain, false, 'no policy: the field is omitted, not undefined-valued')
    assert.match(plain.message, /the next notification submit or tick uses them immediately/)

    // createHostSettingsOperations is built early in apply, before the policy
    // service exists. It must read `superagentNotifyPolicy` at save time.
    process.env.DSH_HOME = stores.root
    let recalculateCalls = 0
    let service: unknown
    const lookups: string[] = []
    const fakeCtx = {
      get(name: string): unknown {
        if (name === NOTIFY_POLICY_SERVICE_NAME) {
          lookups.push(name)
          return service
        }
        return undefined
      },
    } as unknown as Parameters<typeof createHostSettingsOperations>[0]
    const hostOps = createHostSettingsOperations(fakeCtx)
    assert.deepEqual(lookups, [], 'building the host operations does not capture the policy service early')

    // Before the Host provides the policy: save succeeds, omits recalculated.
    const beforeProvide = await hostOps.quietHours.save({ enabled: true, start: '02:00', end: '08:00' })
    assert.equal(beforeProvide.stored, true)
    assert.equal('recalculated' in beforeProvide, false)
    assert.deepEqual(lookups, [NOTIFY_POLICY_SERVICE_NAME], 'the service is looked up per save')
    assert.equal(recalculateCalls, 0)

    // The Host provides the running policy later in apply: the next save uses it.
    service = {
      async recalculate(): Promise<NotificationPolicyTickResult> {
        recalculateCalls += 1
        return recalculateResult({ sent: recalculateBatches(1), pending: 2 })
      },
    }
    const withPolicy = await hostOps.quietHours.save({ enabled: true, start: '02:00', end: '08:00' })
    assert.equal(recalculateCalls, 1)
    assert.deepEqual(withPolicy.recalculated, { sent: 1, digests: 0, pending: 2 })
    assert.match(withPolicy.message, /held notifications were recalculated immediately/)

    // A policy instance without recalculate stays compatible: omitted again.
    service = {}
    const withoutRecalculate = await hostOps.quietHours.save({ enabled: false, start: '22:00', end: '08:00' })
    assert.equal(withoutRecalculate.stored, true)
    assert.deepEqual(withoutRecalculate.settings, { enabled: false, start: '22:00', end: '08:00' })
    assert.equal('recalculated' in withoutRecalculate, false)
    assert.equal(recalculateCalls, 1, 'a policy without recalculate is never asked to recalculate')
    assert.match(withoutRecalculate.message, /the next notification submit or tick uses them immediately/)
    assert.equal(lookups.length, 3, 'every save performs its own lazy lookup')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(stores.root, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* Owner-settings controller Feishu binding                            */
/* ------------------------------------------------------------------ */

test('owner-settings binding status/bind/rebind/unbind need no caller Session and persist across a restart', async () => {
  const stores = await tempStores()
  try {
    const subprocess = discoverySubprocess([
      p2pChat(CHAT),
      p2pChat(SECOND_CHAT, { name: 'Second chat' }),
      p2pChat('oc_group', { chat_mode: 'group' }),
      p2pChat('oc_other_bot', { p2p_target_id: OTHER_BOT }),
      p2pChat('oc_person', { p2p_target_type: 'user', p2p_target_id: 'ou_person' }),
    ])
    // No sessionId / caller is passed anywhere: only the stores, profile and
    // current-controller reader are configured.
    const ops = settingsOperations(stores, subprocess)

    const unset = await ops.feishuBinding.status()
    assert.equal(unset.action, 'controller-feishu-binding-status')
    assert.equal(unset.bound, false)
    assert.equal(unset.state, 'unset')
    assert.equal(unset.controllerAvailable, true)
    assert.equal(unset.controllerSessionId, 'controller-1')
    assert.equal(unset.profile, PROFILE)
    assert.equal(unset.botOpenId, BOT)
    assert.deepEqual(unset.candidates, [
      { chatId: CHAT, name: 'Dedicated bot' },
      { chatId: SECOND_CHAT, name: 'Second chat' },
    ], 'only dedicated-bot p2p chats are candidates: groups, other bots and user p2p chats are excluded')
    assert.equal(unset.candidatesError, undefined)

    // A group chat is never bindable even though discovery returned it.
    await assert.rejects(
      () => ops.feishuBinding.bind({ chatId: 'oc_group' }),
      isBindingError('candidate-not-found'),
    )
    assert.equal(await new ControllerFeishuBindingStore(stores.bindingFile).read(), undefined,
      'a refused candidate writes no binding')

    const bound = await ops.feishuBinding.bind({ chatId: SECOND_CHAT })
    assert.equal(bound.action, 'controller-feishu-binding-bind')
    assert.equal(bound.bound, true)
    assert.equal(bound.state, 'bound')
    assert.deepEqual(bound.binding, {
      chatId: SECOND_CHAT,
      profile: PROFILE,
      botOpenId: BOT,
      source: 'manual',
      boundAt: NOW,
    })
    assert.deepEqual(bound.candidates.map(candidate => candidate.chatId), [CHAT, SECOND_CHAT])

    // The existing Workbench-owned file format is written unchanged.
    const persisted = JSON.parse(await readBytes(stores.bindingFile)) as {
      version: number
      role: string
      status: string
      binding: { kind: string; conversation: { chatId: string }; profile: string; source: string; boundAt: string }
    }
    assert.equal(persisted.version, CONTROLLER_FEISHU_BINDING_VERSION)
    assert.equal(persisted.role, 'controller')
    assert.equal(persisted.status, 'bound')
    assert.equal(persisted.binding.kind, 'p2p')
    assert.deepEqual(persisted.binding.conversation, { chatId: SECOND_CHAT })
    assert.equal(persisted.binding.profile, PROFILE)
    assert.equal(persisted.binding.source, 'manual')

    // Restart: a new store + operations instance still sees the binding.
    const restarted = settingsOperations(stores, discoverySubprocess([p2pChat(CHAT), p2pChat(SECOND_CHAT)]))
    const afterRestart = await restarted.feishuBinding.status()
    assert.equal(afterRestart.bound, true)
    assert.equal(afterRestart.state, 'bound')
    assert.equal(afterRestart.binding?.chatId, SECOND_CHAT)
    assert.equal(afterRestart.controllerAvailable, true)
    assert.equal(afterRestart.binding?.profile, PROFILE)
    assert.equal(await initializeControllerFeishuBinding({
      // A later start must keep the manual binding instead of re-discovering.
      store: new ControllerFeishuBindingStore(stores.bindingFile),
      profile: PROFILE,
      subprocess: discoverySubprocess([p2pChat(CHAT)]),
    }).then(result => result.status), 'already-bound')

    // Rebind replaces the target.
    const rebound = await restarted.feishuBinding.bind({ chatId: CHAT })
    assert.equal(rebound.binding.chatId, CHAT)
    assert.equal(rebound.binding.source, 'manual')
    assert.equal((await restarted.feishuBinding.status()).binding?.chatId, CHAT)

    const unbound = await restarted.feishuBinding.unbind()
    assert.equal(unbound.action, 'controller-feishu-binding-unbind')
    assert.equal(unbound.bound, false)
    assert.equal(unbound.state, 'unbound')
    assert.equal(unbound.unboundAt, NOW)
    assert.deepEqual(JSON.parse(await readBytes(stores.bindingFile)), {
      version: 1,
      role: 'controller',
      status: 'unbound',
      unboundAt: NOW,
    }, 'unbind persists the explicit unbound marker')

    // Restart after unbind: still explicitly unbound, not re-discovered.
    const restartSubprocess = discoverySubprocess([p2pChat(CHAT)])
    const opsAfterUnbind = settingsOperations(stores, restartSubprocess)
    const statusAfterUnbind = await opsAfterUnbind.feishuBinding.status()
    assert.equal(statusAfterUnbind.bound, false)
    assert.equal(statusAfterUnbind.state, 'unbound')
    assert.equal(statusAfterUnbind.binding, undefined)
    assert.match(statusAfterUnbind.unboundReason ?? '', /explicitly unbound/)
    assert.deepEqual(statusAfterUnbind.candidates.map(candidate => candidate.chatId), [CHAT])
    assert.equal((await initializeControllerFeishuBinding({
      store: new ControllerFeishuBindingStore(stores.bindingFile),
      profile: PROFILE,
      subprocess: restartSubprocess,
    })).status, 'already-unbound')
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('without a current controller the status stays readable, bind is refused and unbind still persists explicit unbound', async () => {
  const stores = await tempStores()
  try {
    // First bind while a controller exists so the saved state can be observed.
    const withController = settingsOperations(stores, discoverySubprocess([p2pChat(CHAT)]))
    await withController.feishuBinding.bind({ chatId: CHAT })
    const boundBefore = await readBytes(stores.bindingFile)

    const subprocess = discoverySubprocess([p2pChat(CHAT)])
    const ops = settingsOperations(stores, subprocess, { controllerSessionId: async () => undefined })

    const status = await ops.feishuBinding.status()
    assert.equal(status.controllerAvailable, false)
    assert.equal(status.controllerSessionId, undefined)
    assert.equal(status.state, 'bound')
    assert.equal(status.bound, true, 'the persisted binding for the configured profile is still shown')
    assert.equal(status.binding?.chatId, CHAT)
    assert.deepEqual(status.candidates.map(candidate => candidate.chatId), [CHAT],
      'status still discovers candidates while no controller exists')
    assert.match(status.message, /No current Portfolio Controller is recorded/)

    const spawnsBeforeBind = subprocess.spawns.length
    await assert.rejects(
      () => ops.feishuBinding.bind({ chatId: CHAT }),
      (error: unknown) => error instanceof ControllerFeishuBindingError
        && error.code === 'no-current-controller'
        && /no current Portfolio Controller/.test(error.message)
        && /not changed/.test(error.message),
    )
    assert.equal(subprocess.spawns.length, spawnsBeforeBind,
      'a refused bind spawns no lark-cli discovery')
    assert.equal(await readBytes(stores.bindingFile), boundBefore,
      'a refused bind leaves the saved binding untouched')

    // An empty static controller id is the same "no current controller" state.
    const emptyController = settingsOperations(stores, subprocess, { controllerSessionId: '' })
    await assert.rejects(
      () => emptyController.feishuBinding.bind({ chatId: CHAT }),
      isBindingError('no-current-controller'),
    )
    assert.equal((await emptyController.feishuBinding.status()).controllerAvailable, false)

    // Unbind needs no current controller: it writes the explicit marker.
    const unbound = await ops.feishuBinding.unbind()
    assert.equal(unbound.state, 'unbound')
    assert.equal(unbound.bound, false)
    assert.deepEqual(JSON.parse(await readBytes(stores.bindingFile)), {
      version: 1,
      role: 'controller',
      status: 'unbound',
      unboundAt: NOW,
    })

    const afterUnbind = await settingsOperations(stores, discoverySubprocess([p2pChat(CHAT)]), {
      controllerSessionId: async () => undefined,
    }).feishuBinding.status()
    assert.equal(afterUnbind.controllerAvailable, false)
    assert.equal(afterUnbind.state, 'unbound')
    assert.equal(afterUnbind.bound, false)
    assert.match(afterUnbind.unboundReason ?? '', /explicitly unbound/)
    assert.match(afterUnbind.message, /No current Portfolio Controller is recorded/)

    // Once a controller exists again, bind works against the same file.
    const withNewController = settingsOperations(stores, discoverySubprocess([p2pChat(CHAT)]), {
      controllerSessionId: async () => 'controller-2',
    })
    const statusWithNewController = await withNewController.feishuBinding.status()
    assert.equal(statusWithNewController.controllerAvailable, true)
    assert.equal(statusWithNewController.controllerSessionId, 'controller-2')
    const rebound = await withNewController.feishuBinding.bind({ chatId: CHAT })
    assert.equal(rebound.binding.chatId, CHAT)
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('owner-settings binding reports lark-cli failures and an unconfigured profile readably without changing the binding', async () => {
  const stores = await tempStores()
  try {
    const ops = settingsOperations(stores, discoverySubprocess([p2pChat(CHAT)]))
    await ops.feishuBinding.bind({ chatId: CHAT })
    const before = await readBytes(stores.bindingFile)

    // lark-cli exited non-zero / reported failure.
    const failing = new FakeSubprocess(() => ({ stderr: 'not logged in', exitCode: 1 }))
    const failingOps = settingsOperations(stores, failing)
    const failingStatus = await failingOps.feishuBinding.status()
    assert.equal(failingStatus.bound, true, 'the current binding is still shown when candidates fail')
    assert.equal(failingStatus.binding?.chatId, CHAT)
    assert.deepEqual(failingStatus.candidates, [])
    assert.equal(failingStatus.candidatesError?.code, 'command-failed')
    assert.match(failingStatus.candidatesError?.message ?? '', /not logged in/)
    assert.match(failingStatus.message, /Candidates unavailable/)
    await assert.rejects(
      () => failingOps.feishuBinding.bind({ chatId: CHAT }),
      (error: unknown) => error instanceof ControllerFeishuBindingError
        && error.code === 'discovery-failed' && /not logged in/.test(error.message),
    )
    assert.equal(await readBytes(stores.bindingFile), before, 'a failed discovery writes nothing')

    // A JSON failure envelope is also readable.
    const envelopeFailure = new FakeSubprocess(() => ({
      stdout: JSON.stringify({ ok: false, error: { message: 'token expired' } }),
    }))
    await assert.rejects(
      () => settingsOperations(stores, envelopeFailure).feishuBinding.bind({ chatId: CHAT }),
      (error: unknown) => error instanceof ControllerFeishuBindingError
        && error.code === 'discovery-failed' && /token expired/.test(error.message),
    )
    assert.equal(await readBytes(stores.bindingFile), before)

    // lark-cli executable missing (spawn ENOENT).
    const missing = {
      spawn: () => {
        throw Object.assign(new Error('spawn lark-cli MIA ENOENT'), { code: 'ENOENT' })
      },
    } as unknown as NotifySubprocessRuntime
    const missingStatus = await settingsOperations(stores, missing).feishuBinding.status()
    assert.equal(missingStatus.candidatesError?.code, 'command-not-found')
    assert.equal(missingStatus.bound, true)
    await assert.rejects(
      () => settingsOperations(stores, missing).feishuBinding.bind({ chatId: CHAT }),
      (error: unknown) => error instanceof ControllerFeishuBindingError
        && error.code === 'discovery-failed' && /lark-cli bot lookup failed/.test(error.message),
    )
    assert.equal(await readBytes(stores.bindingFile), before)

    // The Host exposes no subprocess service at all.
    const noSubprocess = await settingsOperations(stores, undefined).feishuBinding.status()
    assert.equal(noSubprocess.candidatesError?.code, 'subprocess-unavailable')
    assert.match(noSubprocess.candidatesError?.message ?? '', /subprocess/i)
    await assert.rejects(
      () => settingsOperations(stores, undefined).feishuBinding.bind({ chatId: CHAT }),
      (error: unknown) => error instanceof ControllerFeishuBindingError && error.code === 'discovery-failed',
    )
    assert.equal(await readBytes(stores.bindingFile), before)

    // notify.larkCli.profile is not configured (or only whitespace).
    for (const profile of ['', '   ']) {
      const unconfigured = settingsOperations(stores, discoverySubprocess([p2pChat(CHAT)]), { profile })
      const status = await unconfigured.feishuBinding.status()
      assert.equal(status.bound, false, 'an unconfigured dedicated-bot profile leaves the binding unusable')
      assert.equal(status.binding, undefined)
      assert.equal(status.profile, undefined)
      assert.equal(status.candidatesError?.code, 'profile-unconfigured')
      assert.match(status.candidatesError?.message ?? '', /profile is not configured/)
      await assert.rejects(
        () => unconfigured.feishuBinding.bind({ chatId: CHAT }),
        (error: unknown) => error instanceof ControllerFeishuBindingError
          && error.code === 'profile-unconfigured' && /profile is not configured/.test(error.message),
      )
      assert.equal(await readBytes(stores.bindingFile), before, 'no profile failure changes the binding')
    }

    // A binding written for another dedicated-bot profile is not usable here,
    // and a candidate of the old profile is not bindable under the new one.
    const otherProfile = settingsOperations(stores, discoverySubprocess([p2pChat(CHAT)], OTHER_BOT), {
      profile: 'another-bot',
    })
    const otherStatus = await otherProfile.feishuBinding.status()
    assert.equal(otherStatus.bound, false)
    assert.equal(otherStatus.state, 'bound')
    assert.equal(otherStatus.binding, undefined)
    assert.match(otherStatus.unboundReason ?? '', /another-bot/)
    await assert.rejects(
      () => otherProfile.feishuBinding.bind({ chatId: CHAT }),
      isBindingError('candidate-not-found'),
    )
    assert.equal(await readBytes(stores.bindingFile), before)

    // An empty chatId is refused before touching anything.
    await assert.rejects(
      () => ops.feishuBinding.bind({ chatId: '   ' }),
      (error: unknown) => error instanceof ControllerFeishuBindingError && error.code === 'invalid-request',
    )
    assert.equal(await readBytes(stores.bindingFile), before)
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* Boundary: no model tool / command action, no sessionId              */
/* ------------------------------------------------------------------ */

test('settings operations add no superagent-workspace command action', () => {
  for (const action of [
    'settings',
    'settings-read',
    'settings-quiet-hours-save',
    'settings-controller-feishu-binding-bind',
    'settings-controller-feishu-binding-unbind',
  ]) {
    assert.throws(
      () => parseWorkspaceCommandInput(JSON.stringify({ action })),
      /Unsupported Workspace action/,
      `${action} is not a human command action`,
    )
  }
})

test('settings operations take no sessionId and work with no Agent or Session state', async () => {
  const stores = await tempStores()
  try {
    // No caller, no Agent, no live Session: quiet-hours read/save and binding
    // status all succeed from the stores and Config alone.
    const ops = createPluginSettingsOperations({
      quietHoursStore: new NotificationQuietHoursStore(stores.quietFile),
      bindingStore: new ControllerFeishuBindingStore(stores.bindingFile),
      profile: PROFILE,
      command: 'lark-cli-test',
      now: () => NOW,
      subprocess: discoverySubprocess([p2pChat(CHAT)]),
      controllerSessionId: 'only-current-controller-role-is-read',
    })
    const saved = await ops.quietHours.save({ enabled: true, start: '02:00', end: '08:00' })
    assert.equal(saved.digestAt, '08:00')
    const status = await ops.feishuBinding.status()
    assert.equal(status.controllerAvailable, true)
    assert.equal(status.candidates.length, 1)

    // The operations surface is exactly quietHours + feishuBinding; there is
    // no model-facing execute / tool entry point on it.
    assert.deepEqual(Object.keys(ops).sort(), ['feishuBinding', 'quietHours'])
    assert.deepEqual(Object.keys(ops.quietHours).sort(), ['read', 'save'])
    assert.deepEqual(Object.keys(ops.feishuBinding).sort(), ['bind', 'status', 'unbind'])
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})
