import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  CONTROLLER_FEISHU_BINDING_VERSION,
  ControllerFeishuBindingError,
  ControllerFeishuBindingStore,
  createControllerFeishuConversationDirectory,
  discoverControllerFeishuP2pCandidates,
  initializeControllerFeishuBinding,
  readControllerFeishuBinding,
  validateControllerFeishuBindingState,
} from '../src/controller-feishu-binding.js'
import type {
  NotifySubprocessHandle,
  NotifySubprocessRuntime,
  NotifySubprocessSpawnSpec,
} from '../src/notification-lark.js'

const PROFILE = 'free-bot'
const BOT = 'ou_dedicated_bot'
const OTHER_BOT = 'ou_other_bot'
const CHAT = 'oc_owner_p2p'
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

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

async function tempFile(): Promise<{ root: string; file: string }> {
  const root = await mkdtemp(join(tmpdir(), 'controller-feishu-binding-'))
  return { root, file: join(root, 'data', 'controller-feishu-binding.json') }
}

test('the binding store persists the controller p2p across store instances', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    assert.equal(await store.read(), undefined, 'a missing file is the undecided state')
    assert.equal(store.path(), file)

    const bound = await store.bind({
      chatId: CHAT,
      profile: PROFILE,
      botOpenId: BOT,
      source: 'manual',
      now: NOW,
    })
    assert.deepEqual(bound, {
      version: CONTROLLER_FEISHU_BINDING_VERSION,
      role: 'controller',
      status: 'bound',
      binding: {
        kind: 'p2p',
        conversation: { chatId: CHAT },
        profile: PROFILE,
        botOpenId: BOT,
        source: 'manual',
        boundAt: NOW,
      },
    })

    const fromDisk = await new ControllerFeishuBindingStore(file).read()
    assert.deepEqual(fromDisk, bound, 'a new store instance reads the same binding after a restart')
    const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    assert.equal(raw.version, CONTROLLER_FEISHU_BINDING_VERSION)
    assert.equal(raw.status, 'bound')
    assert.equal(raw.role, 'controller')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an explicit unbind persists an unbound marker across store instances', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    await store.bind({ chatId: CHAT, profile: PROFILE, source: 'initial', now: NOW })
    const unbound = await store.unbind('2026-12-30T02:00:00.000Z')
    assert.equal(unbound.status, 'unbound')
    assert.equal(unbound.role, 'controller')
    assert.equal(unbound.unboundAt, '2026-12-30T02:00:00.000Z')
    assert.deepEqual(await new ControllerFeishuBindingStore(file).read(), unbound)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('discovery accepts only the dedicated bot owner p2p and refuses groups, other bots and non-p2p chats', async () => {
  const subprocess = discoverySubprocess([
    p2pChat(CHAT),
    p2pChat('oc_group', { chat_mode: 'group' }),
    p2pChat('oc_other_bot', { p2p_target_id: OTHER_BOT }),
    p2pChat('oc_person', { p2p_target_type: 'user', p2p_target_id: 'ou_person' }),
    p2pChat('oc_no_mode', { chat_mode: undefined }),
    p2pChat('oc_no_target_type', { p2p_target_type: undefined }),
    p2pChat('oc_dissolved', { chat_status: 'dissolved' }),
    { chat_id: 'oc_bare', chat_mode: 'p2p' },
    { chat_id: 'oc_not_a_record' },
    'not-a-chat-record',
  ])

  const result = await discoverControllerFeishuP2pCandidates({
    profile: PROFILE,
    command: 'lark-cli-test',
    subprocess,
  })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.botOpenId, BOT)
  assert.deepEqual(result.candidates, [{ chatId: CHAT, name: 'Dedicated bot' }])

  assert.equal(subprocess.spawns.length, 2, 'bot info then the owner p2p list')
  const botArgv = subprocess.spawns[0]!.argv
  assert.equal(botArgv[0], 'lark-cli-test')
  assert.equal(flagValue(botArgv, '--profile'), PROFILE)
  assert.ok(botArgv.includes('/open-apis/bot/v3/info'))
  assert.equal(flagValue(botArgv, '--as'), 'bot')
  const listArgv = subprocess.spawns[1]!.argv
  assert.equal(flagValue(listArgv, '--profile'), PROFILE)
  assert.ok(listArgv.includes('+chat-list'))
  assert.equal(flagValue(listArgv, '--as'), 'user')
  assert.ok(listArgv.includes('--types=p2p'))
})

test('an unconfigured dedicated-bot profile stays unbound and never spawns lark-cli', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    const subprocess = new FakeSubprocess(() => assert.fail('lark-cli must not run without a profile'))
    const result = await initializeControllerFeishuBinding({
      store,
      profile: '',
      command: 'lark-cli',
      subprocess,
    })
    assert.equal(result.status, 'profile-unconfigured')
    assert.equal(await store.read(), undefined, 'nothing is written without a profile')
    assert.equal(subprocess.spawns.length, 0)

    const discovery = await discoverControllerFeishuP2pCandidates({ profile: '   ', subprocess })
    assert.equal(discovery.ok, false)
    if (!discovery.ok) assert.equal(discovery.code, 'profile-unconfigured')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the first start seeds the binding from the dedicated bot owner p2p', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    const subprocess = discoverySubprocess([p2pChat(CHAT), p2pChat('oc_group', { chat_mode: 'group' })])
    const seeded = await initializeControllerFeishuBinding({
      store,
      profile: PROFILE,
      command: 'lark-cli-test',
      subprocess,
      now: () => Date.parse(NOW),
    })
    assert.equal(seeded.status, 'bound')
    assert.deepEqual(seeded.binding, {
      kind: 'p2p',
      conversation: { chatId: CHAT },
      profile: PROFILE,
      botOpenId: BOT,
      source: 'initial',
      boundAt: NOW,
    })

    const state = await store.read()
    assert.equal(state?.status, 'bound')
    if (state?.status === 'bound') assert.deepEqual(state.binding, seeded.binding)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a persisted binding is kept across restarts and is never rediscovered', async () => {
  const { root, file } = await tempFile()
  try {
    const first = new ControllerFeishuBindingStore(file)
    const seeded = await initializeControllerFeishuBinding({
      store: first,
      profile: PROFILE,
      subprocess: discoverySubprocess([p2pChat(CHAT)]),
    })
    assert.equal(seeded.status, 'bound')

    const secondSubprocess = discoverySubprocess([p2pChat('oc_new_chat')])
    const restarted = await initializeControllerFeishuBinding({
      store: new ControllerFeishuBindingStore(file),
      profile: PROFILE,
      subprocess: secondSubprocess,
    })
    assert.equal(restarted.status, 'already-bound')
    assert.equal(restarted.binding?.conversation.chatId, CHAT)
    assert.equal(secondSubprocess.spawns.length, 0, 'existing state is never re-discovered')
    assert.deepEqual(await new ControllerFeishuBindingStore(file).read(), await first.read())
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an explicit unbind is remembered after restart and blocks automatic restoration', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    const seeded = await initializeControllerFeishuBinding({
      store,
      profile: PROFILE,
      subprocess: discoverySubprocess([p2pChat(CHAT)]),
    })
    assert.equal(seeded.status, 'bound')
    await store.unbind(NOW)

    const subprocess = discoverySubprocess([p2pChat(CHAT)])
    const restarted = await initializeControllerFeishuBinding({
      store: new ControllerFeishuBindingStore(file),
      profile: PROFILE,
      subprocess,
    })
    assert.equal(restarted.status, 'already-unbound')
    assert.equal(subprocess.spawns.length, 0, 'an unbind is not a reason to rediscover the old chat')

    const state = await new ControllerFeishuBindingStore(file).read()
    assert.equal(state?.status, 'unbound')

    const directory = createControllerFeishuConversationDirectory({
      store: new ControllerFeishuBindingStore(file),
      profile: PROFILE,
      controllerSessionId: 'controller-1',
    })
    assert.deepEqual(await directory.listBySession('controller-1'), [])
    assert.equal(await directory.resolve({ chatId: CHAT }), undefined)
    assert.equal(await directory.canSend({ chatId: CHAT }), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a discovery failure writes nothing so a later start can still seed; ambiguity is not guessed either', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    const failing = new FakeSubprocess(() => ({ stderr: 'not logged in', exitCode: 1 }))
    const failed = await initializeControllerFeishuBinding({
      store,
      profile: PROFILE,
      command: 'lark-cli-test',
      subprocess: failing,
    })
    assert.equal(failed.status, 'discovery-failed')
    assert.equal(await store.read(), undefined, 'a failed discovery leaves the seed retryable')

    const ambiguous = await initializeControllerFeishuBinding({
      store,
      profile: PROFILE,
      command: 'lark-cli-test',
      subprocess: discoverySubprocess([p2pChat('oc_one'), p2pChat('oc_two')]),
    })
    assert.equal(ambiguous.status, 'ambiguous')
    assert.equal(ambiguous.candidates?.length, 2)
    assert.equal(await store.read(), undefined, 'several candidates do not create a binding')

    const seeded = await initializeControllerFeishuBinding({
      store,
      profile: PROFILE,
      command: 'lark-cli-test',
      subprocess: discoverySubprocess([p2pChat('oc_one')]),
    })
    assert.equal(seeded.status, 'bound')
    assert.equal(seeded.binding?.conversation.chatId, 'oc_one')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the own directory exposes only the current controller session\'s binding', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    await store.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })
    let controller = 'controller-1'
    const directory = createControllerFeishuConversationDirectory({
      store,
      profile: PROFILE,
      controllerSessionId: () => controller,
    })

    assert.deepEqual(await directory.listBySession('controller-1'), [
      { conversation: { chatId: CHAT }, sessionId: 'controller-1' },
    ])
    assert.deepEqual(await directory.listBySession('another-session'), [])
    assert.deepEqual(await directory.listBySession(''), [])
    assert.deepEqual(await directory.resolve({ chatId: CHAT }), {
      conversation: { chatId: CHAT },
      sessionId: 'controller-1',
    })
    assert.equal(await directory.canSend({ chatId: CHAT }), true)
    assert.equal(await directory.resolve({ chatId: 'oc_someone_else' }), undefined)
    assert.equal(await directory.canSend({ chatId: 'oc_someone_else' }), false)
    assert.equal(await directory.resolve({ chatId: CHAT, threadId: 'omt_not_this_p2p' }), undefined)
    assert.equal(await directory.canSend({ chatId: CHAT, threadId: 'omt_not_this_p2p' }), false)

    // The binding is to the controller role, not to a Session id: a rebuilt
    // controller Session reaches the same p2p chat and the old one is gone.
    controller = 'controller-2'
    assert.deepEqual(await directory.listBySession('controller-1'), [])
    assert.deepEqual(await directory.listBySession('controller-2'), [
      { conversation: { chatId: CHAT }, sessionId: 'controller-2' },
    ])

    await store.unbind()
    assert.deepEqual(await directory.listBySession('controller-2'), [])
    assert.equal(await directory.resolve({ chatId: CHAT }), undefined)
    assert.equal(await directory.canSend({ chatId: CHAT }), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the own directory reads unbound for a missing, unconfigured-profile, other-profile or non-p2p state', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    const withProfile = (profile: string): ReturnType<typeof createControllerFeishuConversationDirectory> => (
      createControllerFeishuConversationDirectory({
        store,
        profile,
        controllerSessionId: 'controller-1',
      })
    )

    assert.deepEqual(await withProfile(PROFILE).listBySession('controller-1'), [], 'no state is unbound')
    assert.equal(await withProfile(PROFILE).canSend({ chatId: CHAT }), false)

    await store.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })
    assert.deepEqual(await withProfile('').listBySession('controller-1'), [], 'an empty profile stays unbound')
    assert.equal(await withProfile('').canSend({ chatId: CHAT }), false)
    assert.deepEqual(await withProfile('another-profile').listBySession('controller-1'), [], 'another bot profile is not this binding')
    assert.equal(await withProfile('another-profile').canSend({ chatId: CHAT }), false)
    assert.equal((await withProfile(PROFILE).listBySession('controller-1')).length, 1)

    // A tampered / legacy record that names a group is not a p2p binding and
    // must read as unbound, not throw out of the notification question.
    const raw = JSON.parse(await readFile(file, 'utf8')) as { binding: { kind: string } }
    raw.binding.kind = 'group'
    await writeFile(file, JSON.stringify(raw), 'utf8')
    assert.deepEqual(await withProfile(PROFILE).listBySession('controller-1'), [])
    assert.equal(await withProfile(PROFILE).resolve({ chatId: CHAT }), undefined)
    assert.equal(await withProfile(PROFILE).canSend({ chatId: CHAT }), false)
    await assert.rejects(
      () => store.read(),
      (error: unknown) => error instanceof ControllerFeishuBindingError && error.code === 'invalid-state',
    )

    // Unrelated malformed state reads as unbound as well.
    await writeFile(file, '{not json', 'utf8')
    assert.deepEqual(await withProfile(PROFILE).listBySession('controller-1'), [])
    assert.equal(await withProfile(PROFILE).canSend({ chatId: CHAT }), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the usable-binding reader refuses a missing profile, unbound and other-profile state', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    assert.equal(await readControllerFeishuBinding({ store, profile: PROFILE }), undefined)

    await store.bind({ chatId: CHAT, profile: PROFILE, source: 'manual', now: NOW })
    assert.equal((await readControllerFeishuBinding({ store, profile: PROFILE }))?.conversation.chatId, CHAT)
    assert.equal(await readControllerFeishuBinding({ store, profile: '' }), undefined)
    assert.equal(await readControllerFeishuBinding({ store, profile: 'other' }), undefined)

    await store.unbind()
    assert.equal(await readControllerFeishuBinding({ store, profile: PROFILE }), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('binding state validation refuses non-p2p targets, threads and unknown versions', () => {
  const bound = {
    version: 1,
    role: 'controller',
    status: 'bound',
    binding: {
      kind: 'p2p',
      conversation: { chatId: CHAT },
      profile: PROFILE,
      source: 'initial',
      boundAt: NOW,
    },
  }
  assert.deepEqual(validateControllerFeishuBindingState(bound), bound)

  const group = structuredClone(bound) as { binding: { kind: string } }
  group.binding.kind = 'group'
  assert.throws(() => validateControllerFeishuBindingState(group), /p2p/)

  const threaded = structuredClone(bound) as { binding: { conversation: Record<string, string> } }
  threaded.binding.conversation.threadId = 'omt_topic'
  assert.throws(() => validateControllerFeishuBindingState(threaded), /threadId/)

  const noProfile = structuredClone(bound) as { binding: { profile: string } }
  noProfile.binding.profile = ''
  assert.throws(() => validateControllerFeishuBindingState(noProfile), /profile/)

  assert.throws(
    () => validateControllerFeishuBindingState({ ...bound, version: 2 }),
    /unsupported version/,
  )
  assert.throws(
    () => validateControllerFeishuBindingState({ ...bound, role: 'worker' }),
    /controller role/,
  )
})
