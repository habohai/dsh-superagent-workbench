import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Config as ConfigSchema } from '../src/config.js'
import type { Config } from '../src/config.js'
import { ControllerFeishuBindingStore } from '../src/controller-feishu-binding.js'
import type {
  NotifySubprocessHandle,
  NotifySubprocessRuntime,
  NotifySubprocessSpawnSpec,
} from '../src/notification-lark.js'
import type { NotificationPolicyTickResult } from '../src/notification-policy.js'
import { NotificationQuietHoursStore } from '../src/notification-store.js'
import { createPluginSettingsOperations } from '../src/settings-operations.js'
import type { PluginSettingsOperations, PluginSettingsOperationsOptions } from '../src/settings-operations.js'
import {
  SETTINGS_ACTION_BIND,
  SETTINGS_ACTION_QUIET_HOURS_SET,
  SETTINGS_ACTION_UNBIND,
  SETTINGS_MAX_BODY_BYTES,
  SUPERAGENT_SETTINGS_PATH,
  createSettingsDeploymentSnapshot,
  handleSettingsRequest,
} from '../src/settings-route.js'
import type { SettingsDeploymentSnapshot } from '../src/settings-route.js'

const PROFILE = 'free-bot'
const BOT = 'ou_dedicated_bot'
const CHAT = 'oc_owner_p2p'
const SECOND_CHAT = 'oc_second_p2p'
const NOW = '2026-12-30T01:02:03.000Z'
const CONTROLLER = 'controller-session-1'

const OWNER_PEER = { principal: { kind: 'owner' } } as const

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

function p2pChat(chatId: string, name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chat_id: chatId,
    chat_mode: 'p2p',
    chat_status: 'normal',
    name,
    p2p_target_type: 'bot',
    p2p_target_id: BOT,
    owner_id: 'ou_owner',
    owner_id_type: 'open_id',
    ...overrides,
  }
}

function discoverySubprocess(
  chats: readonly unknown[] = [p2pChat(CHAT, 'First bot'), p2pChat(SECOND_CHAT, 'Second bot')],
  botOpenId = BOT,
): FakeSubprocess {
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
  const root = await mkdtemp(join(tmpdir(), 'superagent-settings-route-'))
  return {
    root,
    quietFile: join(root, 'data', 'notification-quiet-hours.json'),
    bindingFile: join(root, 'data', 'controller-feishu-binding.json'),
  }
}

function operationsFor(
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
    controllerSessionId: CONTROLLER,
    ...(subprocess === undefined ? {} : { subprocess }),
    ...overrides,
  })
}

function defaultDeployment(): SettingsDeploymentSnapshot {
  return createSettingsDeploymentSnapshot(ConfigSchema({} as Config))
}

interface RouteCall {
  status: number
  text: string
  value: any
  headers: Headers
}

async function route(
  operations: PluginSettingsOperations,
  deployment: SettingsDeploymentSnapshot,
  request: Request,
  ...peerArgs: unknown[]
): Promise<RouteCall> {
  const peer = peerArgs.length === 0 ? OWNER_PEER : peerArgs[0]
  const response = await handleSettingsRequest(operations, deployment, request, peer)
  const text = await response.text()
  return {
    status: response.status,
    text,
    value: text === '' ? undefined : JSON.parse(text),
    headers: response.headers,
  }
}

function getRequest(query = ''): Request {
  return new Request(`http://settings.local${SUPERAGENT_SETTINGS_PATH}${query}`, { method: 'GET' })
}

function postRequest(
  body: unknown,
  options: { contentType?: string | undefined; raw?: boolean } = {},
): Request {
  const headers: Record<string, string> = {}
  const contentType = 'contentType' in options ? options.contentType : 'application/json'
  if (contentType !== undefined) headers['content-type'] = contentType
  const text = options.raw === true || typeof body === 'string' ? String(body) : JSON.stringify(body)
  return new Request(`http://settings.local${SUPERAGENT_SETTINGS_PATH}`, {
    method: 'POST',
    headers,
    body: text,
  })
}

function quietSave(enabled: unknown, start: unknown, end: unknown, extra: Record<string, unknown> = {}): Request {
  return postRequest({ action: SETTINGS_ACTION_QUIET_HOURS_SET, enabled, start, end, ...extra })
}

function bindRequest(chatId: unknown, extra: Record<string, unknown> = {}): Request {
  return postRequest({ action: SETTINGS_ACTION_BIND, chatId, ...extra })
}

function unbindRequest(extra: Record<string, unknown> = {}): Request {
  return postRequest({ action: SETTINGS_ACTION_UNBIND, ...extra })
}

async function fileText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

/** Wrap real operations so a test can assert exactly which operations ran. */
function trackedOperations(operations: PluginSettingsOperations, calls: string[]): PluginSettingsOperations {
  return {
    quietHours: {
      async read() {
        calls.push('quiet-hours.read')
        return await operations.quietHours.read()
      },
      async save(input) {
        calls.push('quiet-hours.save')
        return await operations.quietHours.save(input)
      },
    },
    feishuBinding: {
      async status() {
        calls.push('feishuBinding.status')
        return await operations.feishuBinding.status()
      },
      async bind(input) {
        calls.push('feishuBinding.bind')
        return await operations.feishuBinding.bind(input)
      },
      async unbind() {
        calls.push('feishuBinding.unbind')
        return await operations.feishuBinding.unbind()
      },
    },
  }
}

/* ------------------------------------------------------------------ */
/* GET: session-free status and read-only deployment snapshot          */
/* ------------------------------------------------------------------ */

test('GET needs no sessionId: it returns quiet hours, binding status/candidates and the deployment snapshot while writing nothing', async () => {
  const stores = await tempStores()
  try {
    const real = operationsFor(stores, discoverySubprocess())
    await real.quietHours.save({ enabled: true, start: '02:00', end: '08:00' })
    await real.feishuBinding.bind({ chatId: CHAT })
    const quietBefore = await fileText(stores.quietFile)
    const bindingBefore = await fileText(stores.bindingFile)
    const calls: string[] = []
    const operations = trackedOperations(real, calls)

    const result = await route(operations, defaultDeployment(), getRequest())
    assert.equal(result.status, 200, result.text)
    assert.deepEqual(calls, ['quiet-hours.read', 'feishuBinding.status'], 'GET performs exactly the two read operations')
    assert.equal(result.value.quietHours.action, 'quiet-hours')
    assert.deepEqual(result.value.quietHours.settings, { enabled: true, start: '02:00', end: '08:00' })
    assert.equal(result.value.quietHours.digestAt, '08:00')
    assert.equal(result.value.quietHours.stored, true)
    assert.match(result.value.quietHours.message, /stored in the plugin data directory/)

    const binding = result.value.feishuBinding
    assert.equal(binding.action, 'controller-feishu-binding-status')
    assert.equal(binding.bound, true)
    assert.equal(binding.state, 'bound')
    assert.equal(binding.binding.chatId, CHAT)
    assert.equal(binding.binding.profile, PROFILE)
    assert.equal(binding.binding.botOpenId, BOT)
    assert.equal(binding.binding.source, 'manual')
    assert.deepEqual(binding.candidates, [
      { chatId: CHAT, name: 'First bot' },
      { chatId: SECOND_CHAT, name: 'Second bot' },
    ])
    assert.equal(binding.controllerAvailable, true)
    assert.equal(binding.controllerSessionId, CONTROLLER)
    assert.equal(binding.profile, PROFILE)
    assert.equal(binding.botOpenId, BOT)
    assert.equal('candidatesError' in binding, false)

    assert.deepEqual(result.value.deployment, defaultDeployment())
    assert.deepEqual(result.value.deployment, {
      worker: { maxConcurrent: 3, globalMaxConcurrent: 6, timeoutMs: 1_800_000 },
      git: { timeoutMs: 120_000, concurrency: 4 },
      run: { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 30_000, outputTailLines: 20 },
      rtk: { enabled: true },
      notify: {
        coalesce: { windowMs: 600_000, maxEvents: 10 },
        bucket: { capacity: 30, refillMs: 120_000 },
        quietHours: {
          allow: [],
          timeZone: 'Asia/Shanghai',
          perChat: {},
        },
        larkCli: {
          transport: 'lark-cli',
          command: 'lark-cli',
          profile: '',
          chatAllowlist: [],
          cardCallbacks: false,
        },
      },
      verify: { timing: 'each', repos: {} },
    })
    assert.deepEqual(
      Object.keys(result.value.deployment.notify.quietHours).sort(),
      ['allow', 'perChat', 'timeZone'],
      'the snapshot quietHours carries only the read-only advanced fields',
    )
    assert.equal(result.text.includes('sessionId'), false, 'the response never carries a session id')
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.equal(await fileText(stores.quietFile), quietBefore, 'GET leaves quiet hours byte-for-byte intact')
    assert.equal(await fileText(stores.bindingFile), bindingBefore, 'GET leaves the binding file byte-for-byte intact')
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('GET without any saved setting reads the existing defaults and creates no file', async () => {
  const stores = await tempStores()
  try {
    const operations = operationsFor(stores, discoverySubprocess())
    const result = await route(operations, defaultDeployment(), getRequest())
    assert.equal(result.status, 200, result.text)
    assert.deepEqual(result.value.quietHours.settings, { enabled: true, start: '22:00', end: '08:00' })
    assert.equal(result.value.quietHours.stored, false)
    assert.equal(result.value.feishuBinding.bound, false)
    assert.equal(result.value.feishuBinding.state, 'unset')
    assert.equal(result.value.feishuBinding.controllerAvailable, true)
    assert.equal(await fileText(stores.quietFile), undefined, 'GET never creates notification-quiet-hours.json')
    assert.equal(await fileText(stores.bindingFile), undefined, 'GET never creates controller-feishu-binding.json')
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('the deployment snapshot mirrors the effective Config overrides and stays read-only across requests', async () => {
  const stores = await tempStores()
  try {
    const effective = ConfigSchema({
      worker: { maxConcurrent: 2, globalMaxConcurrent: 5, timeoutMs: 12_345 },
      git: { timeoutMs: 60_000, concurrency: 3 },
      run: { heartbeatIntervalMs: 1_500, heartbeatTimeoutMs: 4_500, outputTailLines: 42 },
      rtk: { enabled: false },
      notify: {
        coalesce: { windowMs: 120_000, maxEvents: 7 },
        bucket: { capacity: 4, refillMs: 90_000 },
        quietHours: {
          enabled: false,
          start: '23:30',
          end: '06:15',
          allow: ['needs-human'],
          digestAt: '06:45',
          timeZone: 'UTC',
          perChat: { oc_group: { enabled: false, start: '01:00', end: '02:00', allow: ['completed'] } },
        },
        larkCli: {
          transport: 'tool',
          command: '/opt/lark-cli',
          profile: 'bot-profile',
          chatAllowlist: ['oc_a', 'oc_b'],
          cardCallbacks: true,
        },
      },
      verify: {
        timing: 'closeout',
        repos: {
          app: { command: 'pnpm check', timeoutMs: 900_000 },
          docs: { command: 'pnpm docs', timeoutMs: 120_000 },
        },
      },
    })
    const operations = operationsFor(stores, discoverySubprocess())
    const result = await route(operations, createSettingsDeploymentSnapshot(effective), getRequest())
    assert.equal(result.status, 200, result.text)
    assert.deepEqual(result.value.deployment, {
      worker: { maxConcurrent: 2, globalMaxConcurrent: 5, timeoutMs: 12_345 },
      git: { timeoutMs: 60_000, concurrency: 3 },
      run: { heartbeatIntervalMs: 1_500, heartbeatTimeoutMs: 4_500, outputTailLines: 42 },
      rtk: { enabled: false },
      notify: {
        coalesce: { windowMs: 120_000, maxEvents: 7 },
        bucket: { capacity: 4, refillMs: 90_000 },
        quietHours: {
          allow: ['needs-human'],
          timeZone: 'UTC',
          perChat: { oc_group: { enabled: false, start: '01:00', end: '02:00', allow: ['completed'] } },
        },
        larkCli: {
          transport: 'tool',
          command: '/opt/lark-cli',
          profile: 'bot-profile',
          chatAllowlist: ['oc_a', 'oc_b'],
          cardCallbacks: true,
        },
      },
      verify: {
        timing: 'closeout',
        repos: {
          app: { command: 'pnpm check', timeoutMs: 900_000 },
          docs: { command: 'pnpm docs', timeoutMs: 120_000 },
        },
      },
    })
    assert.deepEqual(Object.keys(result.value.deployment).sort(), ['git', 'notify', 'rtk', 'run', 'verify', 'worker'])
    assert.deepEqual(
      Object.keys(result.value.deployment.notify).sort(),
      ['bucket', 'coalesce', 'larkCli', 'quietHours'],
    )
    assert.deepEqual(
      Object.keys(result.value.deployment.notify.quietHours).sort(),
      ['allow', 'perChat', 'timeZone'],
      'the overlaid Config window enabled/start/end/digestAt is not part of the snapshot',
    )
    for (const removed of ['enabled', 'start', 'end', 'digestAt']) {
      assert.equal(
        removed in result.value.deployment.notify.quietHours,
        false,
        `deployment.notify.quietHours.${removed} is never returned`,
      )
    }
    const snapshotJson = JSON.stringify(result.value.deployment.notify.quietHours)
    for (const configWindow of ['23:30', '06:15', '06:45']) {
      assert.equal(snapshotJson.includes(configWindow), false, `the Config window value ${configWindow} is not in the snapshot`)
    }
    // The profile Config itself still keeps the configured window for the
    // runtime overlay and policy normalisation.
    assert.equal(effective.notify.quietHours.enabled, false)
    assert.equal(effective.notify.quietHours.start, '23:30')
    assert.equal(effective.notify.quietHours.end, '06:15')
    assert.equal(effective.notify.quietHours.digestAt, '06:45')
    const originalDeployment = JSON.parse(result.text).deployment as SettingsDeploymentSnapshot
    // The response is a copy: mutating it cannot change the effective Config
    // or the next GET's snapshot.
    result.value.deployment.notify.larkCli.chatAllowlist.push('oc_injected')
    result.value.deployment.notify.quietHours.perChat.oc_group.allow.push('needs-human')
    result.value.deployment.verify.repos.app.command = 'evil'
    assert.deepEqual(effective.notify.larkCli.chatAllowlist, ['oc_a', 'oc_b'])
    assert.deepEqual(effective.notify.quietHours.perChat.oc_group?.allow, ['completed'])
    assert.equal(effective.verify.repos.app?.command, 'pnpm check')
    const again = await route(operations, createSettingsDeploymentSnapshot(effective), getRequest())
    assert.equal(again.status, 200, again.text)
    assert.deepEqual(again.value.deployment, originalDeployment)
    assert.deepEqual(again.value.deployment.verify.repos.app, { command: 'pnpm check', timeoutMs: 900_000 })
    assert.deepEqual(again.value.deployment.notify.larkCli.chatAllowlist, ['oc_a', 'oc_b'])
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* POST quiet-hours-set                                                */
/* ------------------------------------------------------------------ */

test('POST quiet-hours-set saves only enabled/start/end, canonicalizes values and is visible to the next GET', async () => {
  const stores = await tempStores()
  try {
    const operations = operationsFor(stores, discoverySubprocess())
    const saved = await route(operations, defaultDeployment(), quietSave(false, '2:05', '06:30'))
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.value.action, 'quiet-hours-set')
    assert.deepEqual(saved.value.settings, { enabled: false, start: '02:05', end: '06:30' })
    assert.equal(saved.value.digestAt, '06:30')
    assert.equal(saved.value.stored, true)
    assert.match(saved.value.message, /Quiet hours saved: disabled, 02:05–06:30/)
    assert.deepEqual(JSON.parse(await fileText(stores.quietFile) ?? 'null'), {
      enabled: false,
      start: '02:05',
      end: '06:30',
    })
    const read = await route(operations, defaultDeployment(), getRequest())
    assert.equal(read.status, 200, read.text)
    assert.deepEqual(read.value.quietHours.settings, { enabled: false, start: '02:05', end: '06:30' })
    assert.equal(read.value.quietHours.digestAt, '06:30')

    const crossMidnight = await route(operations, defaultDeployment(), quietSave(true, '22:00', '07:00'))
    assert.equal(crossMidnight.status, 200, crossMidnight.text)
    assert.deepEqual(crossMidnight.value.settings, { enabled: true, start: '22:00', end: '07:00' })
    assert.equal(crossMidnight.value.digestAt, '07:00')
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('a saved window is shown by the editable quiet-hours view only; the Read snapshot never exposes Config or saved window values', async () => {
  const stores = await tempStores()
  try {
    // The profile Config still configures the full window; the runtime overlay
    // ignores it once the owner saves a setting.
    const effective = ConfigSchema({
      notify: {
        quietHours: {
          enabled: false,
          start: '23:30',
          end: '06:15',
          allow: ['needs-human'],
          digestAt: '06:45',
          timeZone: 'UTC',
          perChat: { oc_group: { enabled: false, start: '01:00', end: '02:00', allow: ['completed'] } },
        },
      },
    } as unknown as Config)
    const operations = operationsFor(stores, discoverySubprocess())
    const saved = await route(operations, createSettingsDeploymentSnapshot(effective), quietSave(true, '23:00', '07:00'))
    assert.equal(saved.status, 200, saved.text)
    assert.deepEqual(saved.value.settings, { enabled: true, start: '23:00', end: '07:00' })
    assert.equal(saved.value.digestAt, '07:00')

    const read = await route(operations, createSettingsDeploymentSnapshot(effective), getRequest())
    assert.equal(read.status, 200, read.text)
    // The editable view reports the saved window with digestAt following end.
    assert.deepEqual(read.value.quietHours.settings, { enabled: true, start: '23:00', end: '07:00' })
    assert.equal(read.value.quietHours.digestAt, '07:00')
    // The read-only snapshot carries only the advanced fields that stay in effect.
    assert.deepEqual(read.value.deployment.notify.quietHours, {
      allow: ['needs-human'],
      timeZone: 'UTC',
      perChat: { oc_group: { enabled: false, start: '01:00', end: '02:00', allow: ['completed'] } },
    })
    assert.deepEqual(Object.keys(read.value.deployment.notify.quietHours).sort(), ['allow', 'perChat', 'timeZone'])
    for (const removed of ['enabled', 'start', 'end', 'digestAt']) {
      assert.equal(removed in read.value.deployment.notify.quietHours, false, `no ${removed} key after saving a window`)
    }
    const snapshotJson = JSON.stringify(read.value.deployment.notify.quietHours)
    for (const hidden of ['23:00', '07:00', '23:30', '06:15', '06:45']) {
      assert.equal(snapshotJson.includes(hidden), false, `snapshot hides window time ${hidden}`)
    }
    // Profile Config keeps its configured window; the save touched only the
    // owner setting file and never rewrote Config.
    assert.equal(effective.notify.quietHours.enabled, false)
    assert.equal(effective.notify.quietHours.start, '23:30')
    assert.equal(effective.notify.quietHours.end, '06:15')
    assert.equal(effective.notify.quietHours.digestAt, '06:45')
    assert.deepEqual(JSON.parse(await fileText(stores.quietFile) ?? 'null'), {
      enabled: true,
      start: '23:00',
      end: '07:00',
    })
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('POST quiet-hours-set rejects invalid values and unknown fields with stable readable errors and leaves the file untouched', async () => {
  const stores = await tempStores()
  try {
    const operations = operationsFor(stores, discoverySubprocess())
    const before = await fileText(stores.quietFile)
    assert.equal(before, undefined)

    const invalidValues: Array<{ request: Request; pattern: RegExp }> = [
      { request: quietSave(true, '25:00', '08:00'), pattern: /quiet-hours start/ },
      { request: quietSave(true, '02:00', '8:99'), pattern: /quiet-hours end/ },
      { request: quietSave(true, '08:00', '08:00'), pattern: /both 08:00/ },
      { request: quietSave('yes', '02:00', '08:00'), pattern: /enabled value must be true or false/ },
      { request: quietSave(true, 2 as unknown, '08:00'), pattern: /quiet-hours start/ },
      { request: postRequest({ action: SETTINGS_ACTION_QUIET_HOURS_SET, enabled: true, start: '02:00' }), pattern: /quiet-hours end/ },
    ]
    for (const { request, pattern } of invalidValues) {
      const result = await route(operations, defaultDeployment(), request)
      assert.equal(result.status, 400, result.text)
      assert.equal(result.value.error.code, 'notify-quiet-hours-invalid')
      assert.match(result.value.error.message, pattern)
      assert.equal(await fileText(stores.quietFile), before, 'an invalid value never changes the quiet-hours file')
    }

    const unknownTimezone = await route(
      operations,
      defaultDeployment(),
      quietSave(true, '02:00', '08:00', { timeZone: 'UTC' }),
    )
    assert.equal(unknownTimezone.status, 400, unknownTimezone.text)
    assert.equal(unknownTimezone.value.error.code, 'unknown-field')
    assert.match(unknownTimezone.value.error.message, /Unknown field for quiet-hours-set: timeZone/)
    assert.match(unknownTimezone.value.error.message, /Accepted fields are action, enabled, start, end/)
    assert.equal(await fileText(stores.quietFile), before)

    const nested = await route(
      operations,
      defaultDeployment(),
      quietSave(true, '02:00', '08:00', { settings: { enabled: true } }),
    )
    assert.equal(nested.status, 400, nested.text)
    assert.equal(nested.value.error.code, 'unknown-field')
    assert.match(nested.value.error.message, /settings/)
    assert.equal(await fileText(stores.quietFile), before)

    const unknownAction = await route(
      operations,
      defaultDeployment(),
      postRequest({ action: 'save-config', enabled: true }),
    )
    assert.equal(unknownAction.status, 400, unknownAction.text)
    assert.equal(unknownAction.value.error.code, 'unknown-action')
    assert.match(unknownAction.value.error.message, /Unknown settings action "save-config"/)
    assert.match(unknownAction.value.error.message, /quiet-hours-set, controller-feishu-binding-bind, controller-feishu-binding-unbind/)
    assert.equal(await fileText(stores.quietFile), before)

    const oldCommandAction = await route(
      operations,
      defaultDeployment(),
      postRequest({ action: 'notify-quiet-hours-set', enabled: true, start: '02:00', end: '08:00' }),
    )
    assert.equal(oldCommandAction.status, 400, oldCommandAction.text)
    assert.equal(oldCommandAction.value.error.code, 'unknown-action')

    const missingAction = await route(operations, defaultDeployment(), postRequest({ enabled: true }))
    assert.equal(missingAction.status, 400, missingAction.text)
    assert.equal(missingAction.value.error.code, 'invalid-request')
    assert.match(missingAction.value.error.message, /requires an action/)

    const numericAction = await route(operations, defaultDeployment(), postRequest({ action: 7 }))
    assert.equal(numericAction.status, 400, numericAction.text)
    assert.equal(numericAction.value.error.code, 'invalid-request')
    assert.match(numericAction.value.error.message, /action must be a string/)

    const malformed = await route(operations, defaultDeployment(), postRequest('{', { raw: true }))
    assert.equal(malformed.status, 400, malformed.text)
    assert.equal(malformed.value.error.code, 'invalid-request')
    assert.match(malformed.value.error.message, /not valid JSON/)

    for (const body of ['[]', 'null', '"text"', '42']) {
      const nonObject = await route(operations, defaultDeployment(), postRequest(body, { raw: true }))
      assert.equal(nonObject.status, 400, nonObject.text)
      assert.equal(nonObject.value.error.code, 'invalid-request')
      assert.match(nonObject.value.error.message, /must be a JSON object/)
      assert.equal(await fileText(stores.quietFile), before)
    }

    for (const contentType of [undefined, 'text/plain', 'application/x-www-form-urlencoded']) {
      const request = new Request(`http://settings.local${SUPERAGENT_SETTINGS_PATH}`, {
        method: 'POST',
        ...(contentType === undefined ? {} : { headers: { 'content-type': contentType } }),
        body: JSON.stringify({ action: SETTINGS_ACTION_QUIET_HOURS_SET, enabled: true, start: '02:00', end: '08:00' }),
      })
      const result = await route(operations, defaultDeployment(), request)
      assert.equal(result.status, 415, result.text)
      assert.equal(result.value.error.code, 'unsupported-media-type')
      assert.match(result.value.error.message, /content-type: application\/json/)
      assert.equal(await fileText(stores.quietFile), before)
    }

    const tooLarge = await route(
      operations,
      defaultDeployment(),
      postRequest(JSON.stringify({ action: SETTINGS_ACTION_QUIET_HOURS_SET, pad: 'x'.repeat(SETTINGS_MAX_BODY_BYTES) }), { raw: true }),
    )
    assert.equal(tooLarge.status, 413, tooLarge.text)
    assert.equal(tooLarge.value.error.code, 'payload-too-large')
    assert.equal(await fileText(stores.quietFile), before)
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('POST quiet-hours-set passes the recalculation summary through, including a readable error while keeping the saved setting', async () => {
  const stores = await tempStores()
  try {
    let calls = 0
    let mode: 'ok' | 'error' = 'ok'
    const batches = (count: number): NotificationPolicyTickResult['sent'] =>
      Array.from({ length: count }, () => ({})) as unknown as NotificationPolicyTickResult['sent']
    const policy = {
      async recalculate(): Promise<NotificationPolicyTickResult> {
        calls += 1
        return mode === 'ok'
          ? { now: NOW, sent: batches(2), digests: batches(1), pending: 3, buckets: {} }
          : { now: NOW, sent: [], digests: [], pending: 2, buckets: {}, error: 'lark-cli failed: rate limited' }
      },
    }
    const operations = operationsFor(stores, discoverySubprocess(), { notifyPolicy: () => policy })

    const ok = await route(operations, defaultDeployment(), quietSave(true, '2:05', '06:30'))
    assert.equal(ok.status, 200, ok.text)
    assert.equal(calls, 1)
    assert.equal(ok.value.action, 'quiet-hours-set')
    assert.deepEqual(ok.value.settings, { enabled: true, start: '02:05', end: '06:30' })
    assert.equal(ok.value.stored, true)
    assert.deepEqual(ok.value.recalculated, { sent: 2, digests: 1, pending: 3 },
      'the route forwards the same recalculated summary as the old session command')
    assert.equal('error' in ok.value.recalculated, false)
    assert.match(ok.value.message, /recalculated immediately/)

    // Invalid requests and unknown fields are refused before the operation,
    // so they never trigger another recalculation or touch the file.
    const before = await fileText(stores.quietFile)
    for (const request of [
      quietSave(true, '09:00', '09:00'),
      quietSave(true, '25:00', '08:00'),
      quietSave(true, '02:00', '08:00', { timeZone: 'UTC' }),
      postRequest({ action: 'notify-quiet-hours-set', enabled: true, start: '02:00', end: '08:00' }),
    ]) {
      const refused = await route(operations, defaultDeployment(), request)
      assert.equal(refused.status, 400, refused.text)
    }
    assert.equal(calls, 1, 'refused requests never call recalculate')
    assert.equal(await fileText(stores.quietFile), before, 'refused requests leave the saved file untouched')

    // A recalculation failure is readable in the 200 body; the saved setting
    // stays persisted and the next GET reads it back.
    mode = 'error'
    const failedRecalc = await route(operations, defaultDeployment(), quietSave(false, '23:00', '07:00'))
    assert.equal(failedRecalc.status, 200, failedRecalc.text)
    assert.equal(calls, 2)
    assert.equal(failedRecalc.value.action, 'quiet-hours-set')
    assert.deepEqual(failedRecalc.value.settings, { enabled: false, start: '23:00', end: '07:00' })
    assert.equal(failedRecalc.value.stored, true)
    assert.deepEqual(failedRecalc.value.recalculated, {
      sent: 0,
      digests: 0,
      pending: 2,
      error: 'lark-cli failed: rate limited',
    })
    assert.deepEqual(JSON.parse(await fileText(stores.quietFile) ?? 'null'), {
      enabled: false,
      start: '23:00',
      end: '07:00',
    }, 'the saved setting is not rolled back by the recalculation error')
    const read = await route(operations, defaultDeployment(), getRequest())
    assert.equal(read.status, 200, read.text)
    assert.deepEqual(read.value.quietHours.settings, { enabled: false, start: '23:00', end: '07:00' })
    assert.equal(read.value.quietHours.stored, true)
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* POST binding bind / unbind                                          */
/* ------------------------------------------------------------------ */

test('POST bind/rebind/unbind persist the existing binding file and failures change nothing', async () => {
  const stores = await tempStores()
  try {
    const operations = operationsFor(stores, discoverySubprocess())
    const before = await fileText(stores.bindingFile)
    assert.equal(before, undefined)

    for (const extra of [{ sessionId: 'spoofed-session' }, { origin: 'subagent' }, { controllerSessionId: 'x' }]) {
      const unknown = await route(operations, defaultDeployment(), bindRequest(CHAT, extra))
      assert.equal(unknown.status, 400, unknown.text)
      assert.equal(unknown.value.error.code, 'unknown-field')
      assert.match(unknown.value.error.message, /Accepted fields are action, chatId/)
      assert.equal(await fileText(stores.bindingFile), before, 'an unknown bind field never writes the binding')
    }
    for (const chatId of [undefined, '', '   ', 42, null]) {
      const invalid = await route(operations, defaultDeployment(), bindRequest(chatId))
      assert.equal(invalid.status, 400, invalid.text)
      assert.equal(invalid.value.error.code, 'invalid-request')
      assert.match(invalid.value.error.message, /requires a non-empty string chatId/)
      assert.equal(await fileText(stores.bindingFile), before)
    }

    const notCandidate = await route(operations, defaultDeployment(), bindRequest('oc_not_a_candidate'))
    assert.equal(notCandidate.status, 400, notCandidate.text)
    assert.equal(notCandidate.value.error.code, 'candidate-not-found')
    assert.match(notCandidate.value.error.message, /is not an owner p2p chat of the dedicated bot/)
    assert.equal(await fileText(stores.bindingFile), before)

    const bound = await route(operations, defaultDeployment(), bindRequest(CHAT))
    assert.equal(bound.status, 200, bound.text)
    assert.equal(bound.value.action, 'controller-feishu-binding-bind')
    assert.equal(bound.value.bound, true)
    assert.equal(bound.value.state, 'bound')
    assert.equal(bound.value.binding.chatId, CHAT)
    assert.equal(bound.value.binding.profile, PROFILE)
    assert.equal(bound.value.binding.botOpenId, BOT)
    assert.equal(bound.value.binding.source, 'manual')
    assert.equal(bound.value.binding.boundAt, NOW)
    assert.deepEqual(bound.value.candidates, [
      { chatId: CHAT, name: 'First bot' },
      { chatId: SECOND_CHAT, name: 'Second bot' },
    ])
    assert.equal(bound.value.botOpenId, BOT)
    const boundFile = await fileText(stores.bindingFile)
    assert.ok(boundFile)
    const persistedBound = JSON.parse(boundFile) as any
    assert.equal(persistedBound.version, 1)
    assert.equal(persistedBound.role, 'controller')
    assert.equal(persistedBound.status, 'bound')
    assert.equal(persistedBound.binding.conversation.chatId, CHAT)
    assert.equal(persistedBound.binding.profile, PROFILE)
    assert.equal(persistedBound.binding.botOpenId, BOT)
    assert.equal(persistedBound.binding.source, 'manual')

    // A failed candidate check after a successful bind leaves the bound file
    // byte-for-byte intact.
    const failedRebind = await route(operations, defaultDeployment(), bindRequest('oc_still_not_a_candidate'))
    assert.equal(failedRebind.status, 400, failedRebind.text)
    assert.equal(failedRebind.value.error.code, 'candidate-not-found')
    assert.equal(await fileText(stores.bindingFile), boundFile)

    const rebound = await route(operations, defaultDeployment(), bindRequest(SECOND_CHAT))
    assert.equal(rebound.status, 200, rebound.text)
    assert.equal(rebound.value.binding.chatId, SECOND_CHAT)
    assert.equal(rebound.value.binding.source, 'manual')
    const reboundFile = await fileText(stores.bindingFile)
    assert.notEqual(reboundFile, boundFile)
    assert.equal((JSON.parse(reboundFile ?? 'null') as any).binding.conversation.chatId, SECOND_CHAT)

    const read = await route(operations, defaultDeployment(), getRequest())
    assert.equal(read.status, 200, read.text)
    assert.equal(read.value.feishuBinding.bound, true)
    assert.equal(read.value.feishuBinding.binding.chatId, SECOND_CHAT)
    assert.equal(read.value.feishuBinding.controllerAvailable, true)
    assert.equal(read.value.feishuBinding.controllerSessionId, CONTROLLER)

    for (const extra of [{ chatId: CHAT }, { sessionId: 'x' }, { origin: 'subagent' }]) {
      const unknown = await route(operations, defaultDeployment(), unbindRequest(extra))
      assert.equal(unknown.status, 400, unknown.text)
      assert.equal(unknown.value.error.code, 'unknown-field')
      assert.match(unknown.value.error.message, /Accepted fields are action/)
      assert.equal(await fileText(stores.bindingFile), reboundFile, 'an unknown unbind field never writes the binding')
    }

    const unbound = await route(operations, defaultDeployment(), unbindRequest())
    assert.equal(unbound.status, 200, unbound.text)
    assert.equal(unbound.value.action, 'controller-feishu-binding-unbind')
    assert.equal(unbound.value.bound, false)
    assert.equal(unbound.value.state, 'unbound')
    assert.equal(unbound.value.unboundAt, NOW)
    assert.match(unbound.value.message, /explicit unbound marker/)
    const unboundFile = await fileText(stores.bindingFile)
    const persistedUnbound = JSON.parse(unboundFile ?? 'null') as any
    assert.equal(persistedUnbound.status, 'unbound')
    assert.equal(persistedUnbound.unboundAt, NOW)
    assert.equal('binding' in persistedUnbound, false)

    const readUnbound = await route(operations, defaultDeployment(), getRequest())
    assert.equal(readUnbound.status, 200, readUnbound.text)
    assert.equal(readUnbound.value.feishuBinding.bound, false)
    assert.equal(readUnbound.value.feishuBinding.state, 'unbound')
    assert.match(readUnbound.value.feishuBinding.unboundReason, /explicitly unbound/)
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('with no current controller the page reads status but bind is refused; unbind still writes the explicit marker', async () => {
  const stores = await tempStores()
  try {
    const operations = operationsFor(stores, discoverySubprocess(), { controllerSessionId: async () => undefined })
    const read = await route(operations, defaultDeployment(), getRequest())
    assert.equal(read.status, 200, read.text)
    assert.equal(read.value.feishuBinding.controllerAvailable, false)
    assert.equal('controllerSessionId' in read.value.feishuBinding, false)
    assert.equal(read.value.feishuBinding.bound, false)
    assert.match(read.value.feishuBinding.message, /No current Portfolio Controller is recorded/)
    assert.deepEqual(read.value.feishuBinding.candidates, [
      { chatId: CHAT, name: 'First bot' },
      { chatId: SECOND_CHAT, name: 'Second bot' },
    ])

    const refused = await route(operations, defaultDeployment(), bindRequest(CHAT))
    assert.equal(refused.status, 409, refused.text)
    assert.equal(refused.value.error.code, 'no-current-controller')
    assert.match(refused.value.error.message, /no current Portfolio Controller is recorded/)
    assert.equal(await fileText(stores.bindingFile), undefined, 'the refused bind writes nothing')

    const unbound = await route(operations, defaultDeployment(), unbindRequest())
    assert.equal(unbound.status, 200, unbound.text)
    assert.equal(unbound.value.state, 'unbound')
    const afterUnbind = await route(operations, defaultDeployment(), getRequest())
    assert.equal(afterUnbind.status, 200, afterUnbind.text)
    assert.equal(afterUnbind.value.feishuBinding.controllerAvailable, false)
    assert.equal(afterUnbind.value.feishuBinding.state, 'unbound')
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('binding failures map to stable readable errors and leave an existing binding unchanged', async () => {
  const stores = await tempStores()
  try {
    const valid = operationsFor(stores, discoverySubprocess())
    await valid.feishuBinding.bind({ chatId: CHAT })
    const boundBefore = await fileText(stores.bindingFile)

    // Unconfigured dedicated-bot profile: status still readable, bind refused.
    const noProfile = operationsFor(stores, discoverySubprocess(), { profile: '' })
    const read = await route(noProfile, defaultDeployment(), getRequest())
    assert.equal(read.status, 200, read.text)
    assert.equal(read.value.feishuBinding.bound, false, 'a binding saved for another profile is not usable for the configured profile')
    assert.equal(read.value.feishuBinding.state, 'bound', 'the persisted state on disk is still reported')
    assert.match(read.value.feishuBinding.unboundReason, /notify\.larkCli\.profile is not configured/)
    assert.equal(read.value.feishuBinding.candidates.length, 0)
    assert.equal(read.value.feishuBinding.candidatesError.code, 'profile-unconfigured')
    const refusedProfile = await route(noProfile, defaultDeployment(), bindRequest(CHAT))
    assert.equal(refusedProfile.status, 409, refusedProfile.text)
    assert.equal(refusedProfile.value.error.code, 'profile-unconfigured')
    assert.match(refusedProfile.value.error.message, /notify\.larkCli\.profile is not configured/)
    assert.equal(await fileText(stores.bindingFile), boundBefore)

    // Failed lark-cli discovery: bind refused before any write.
    const failing = new FakeSubprocess(() => ({ exitCode: 1, stderr: 'simulated lark-cli failure' }))
    const discoveryFails = operationsFor(stores, failing)
    const failed = await route(discoveryFails, defaultDeployment(), bindRequest(SECOND_CHAT))
    assert.equal(failed.status, 502, failed.text)
    assert.equal(failed.value.error.code, 'discovery-failed')
    assert.match(failed.value.error.message, /Cannot bind the controller Feishu chat/)
    assert.equal(await fileText(stores.bindingFile), boundBefore)

    // Missing subprocess behaves the same readable way.
    const noSubprocess = operationsFor(stores, undefined)
    const missingRuntime = await route(noSubprocess, defaultDeployment(), bindRequest(CHAT))
    assert.ok([409, 502].includes(missingRuntime.status), missingRuntime.text)
    assert.ok(['profile-unconfigured', 'discovery-failed'].includes(missingRuntime.value.error.code))
    assert.equal(await fileText(stores.bindingFile), boundBefore)
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* Owner-only authorization and method/route validation                */
/* ------------------------------------------------------------------ */

test('only an authenticated owner peer may read or write; missing, non-owner and subagent peers are refused without side effects', async () => {
  const stores = await tempStores()
  try {
    const real = operationsFor(stores, discoverySubprocess())
    const calls: string[] = []
    const operations = trackedOperations(real, calls)
    const deployment = defaultDeployment()
    const refusedPeers: Array<{ label: string; peer: unknown; status: number; code: string }> = [
      { label: 'missing peer', peer: undefined, status: 401, code: 'authentication-required' },
      { label: 'null peer', peer: null, status: 401, code: 'authentication-required' },
      { label: 'peer without principal', peer: {}, status: 401, code: 'authentication-required' },
      { label: 'null principal', peer: { principal: null }, status: 401, code: 'authentication-required' },
      { label: 'non-object peer', peer: 'owner', status: 401, code: 'authentication-required' },
      { label: 'principal without kind', peer: { principal: {} }, status: 403, code: 'owner-required' },
      { label: 'share viewer', peer: { principal: { kind: 'share-viewer', shareId: 's' } }, status: 403, code: 'owner-required' },
      { label: 'unknown kind', peer: { principal: { kind: 'guest' } }, status: 403, code: 'owner-required' },
      { label: 'wrong-case owner', peer: { principal: { kind: 'Owner' } }, status: 403, code: 'owner-required' },
      { label: 'subagent principal', peer: { principal: { kind: 'subagent' } }, status: 403, code: 'subagent-refused' },
      { label: 'owner with subagent origin', peer: { principal: { kind: 'owner', origin: 'subagent' } }, status: 403, code: 'subagent-refused' },
    ]
    for (const { label, peer, status, code } of refusedPeers) {
      const read = await route(operations, deployment, getRequest(), peer)
      assert.equal(read.status, status, `${label} GET: ${read.text}`)
      assert.equal(read.value.error.code, code, `${label} GET code`)
      assert.ok(read.value.error.message.length > 0, `${label} GET readable message`)
      const writeQuiet = await route(operations, deployment, quietSave(true, '02:00', '08:00'), peer)
      assert.equal(writeQuiet.status, status, `${label} quiet-hours POST: ${writeQuiet.text}`)
      assert.equal(writeQuiet.value.error.code, code, `${label} quiet-hours POST code`)
      const writeBind = await route(operations, deployment, bindRequest(CHAT), peer)
      assert.equal(writeBind.status, status, `${label} bind POST: ${writeBind.text}`)
      assert.equal(writeBind.value.error.code, code, `${label} bind POST code`)
      const writeUnbind = await route(operations, deployment, unbindRequest(), peer)
      assert.equal(writeUnbind.status, status, `${label} unbind POST: ${writeUnbind.text}`)
      assert.equal(writeUnbind.value.error.code, code, `${label} unbind POST code`)
    }
    assert.match(
      (await route(operations, deployment, getRequest(), { principal: { kind: 'subagent' } })).value.error.message,
      /refuses a subagent source/,
    )
    assert.deepEqual(calls, [], 'a refused request never reaches any settings operation')
    assert.equal(await fileText(stores.quietFile), undefined, 'refused writes never create quiet-hours data')
    assert.equal(await fileText(stores.bindingFile), undefined, 'refused writes never create binding data')

    // Control: the exact same operations succeed for the owner peer.
    const allowed = await route(operations, deployment, getRequest(), OWNER_PEER)
    assert.equal(allowed.status, 200, allowed.text)
    assert.deepEqual(calls, ['quiet-hours.read', 'feishuBinding.status'])
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('methods other than GET/POST, query fields and wrong paths return stable readable errors without changing state', async () => {
  const stores = await tempStores()
  try {
    const real = operationsFor(stores, discoverySubprocess())
    const calls: string[] = []
    const operations = trackedOperations(real, calls)
    const deployment = defaultDeployment()

    for (const method of ['PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      const response = await handleSettingsRequest(
        operations,
        deployment,
        new Request(`http://settings.local${SUPERAGENT_SETTINGS_PATH}`, { method }),
        OWNER_PEER,
      )
      const text = await response.text()
      assert.equal(response.status, 405, `${method}: ${text}`)
      assert.equal(response.headers.get('allow'), 'GET, POST')
      const value = JSON.parse(text) as { error: { code: string; message: string } }
      assert.equal(value.error.code, 'method-not-allowed')
      assert.match(value.error.message, new RegExp(`Method ${method} is not allowed`))
    }

    for (const query of ['?sessionId=some-session', '?action=overview', '?sessionId=x&action=y']) {
      const result = await route(operations, deployment, getRequest(query))
      assert.equal(result.status, 400, `${query}: ${result.text}`)
      assert.equal(result.value.error.code, 'unknown-field')
      assert.match(result.value.error.message, /accepts no query fields/)
      assert.match(result.value.error.message, /never take a sessionId/)
    }
    const postQuery = new Request(
      `http://settings.local${SUPERAGENT_SETTINGS_PATH}?sessionId=some-session`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: SETTINGS_ACTION_QUIET_HOURS_SET, enabled: true, start: '02:00', end: '08:00' }),
      },
    )
    const postWithQuery = await route(operations, deployment, postQuery)
    assert.equal(postWithQuery.status, 400, postWithQuery.text)
    assert.equal(postWithQuery.value.error.code, 'unknown-field')

    const wrongPath = await route(operations, deployment, new Request('http://settings.local/superagent-workbench/api/settings/extra'))
    assert.equal(wrongPath.status, 404, wrongPath.text)
    assert.equal(wrongPath.value.error.code, 'not-found')
    const readPath = await route(operations, deployment, new Request('http://settings.local/superagent-workbench/api/read'))
    assert.equal(readPath.status, 404, readPath.text)

    assert.deepEqual(calls, [], 'rejected methods, queries and paths never reach the settings operations')
    assert.equal(await fileText(stores.quietFile), undefined)
    assert.equal(await fileText(stores.bindingFile), undefined)
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})

test('an existing saved quiet-hours file is preserved by reads and only valid saves replace it', async () => {
  const stores = await tempStores()
  try {
    await mkdir(join(stores.root, 'data'), { recursive: true })
    const existing = '{\n  "enabled": true,\n  "start": "02:00",\n  "end": "08:00"\n}\n'
    await writeFile(stores.quietFile, existing, 'utf8')
    const operations = operationsFor(stores, discoverySubprocess())
    const read = await route(operations, defaultDeployment(), getRequest())
    assert.equal(read.status, 200, read.text)
    assert.deepEqual(read.value.quietHours.settings, { enabled: true, start: '02:00', end: '08:00' })
    assert.equal(read.value.quietHours.stored, true)
    assert.equal(await fileText(stores.quietFile), existing)

    const invalid = await route(operations, defaultDeployment(), quietSave(true, '10:00', '10:00'))
    assert.equal(invalid.status, 400, invalid.text)
    assert.equal(await fileText(stores.quietFile), existing, 'the legacy value survives a rejected save')
  } finally {
    await rm(stores.root, { recursive: true, force: true })
  }
})
