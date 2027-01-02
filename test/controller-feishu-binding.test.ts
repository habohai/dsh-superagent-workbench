import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  CONTROLLER_FEISHU_BINDING_VERSION,
  ControllerFeishuBindingError,
  ControllerFeishuBindingStore,
  createControllerFeishuBindingManagement,
  createControllerFeishuBindingOwnerSettings,
  createControllerFeishuConversationDirectory,
  discoverControllerFeishuP2pCandidates,
  initializeControllerFeishuBinding,
  readControllerFeishuBinding,
  validateControllerFeishuBindingState,
} from '../src/controller-feishu-binding.js'
import type { ControllerFeishuBindingManagementOptions } from '../src/controller-feishu-binding.js'
import { parseWorkspaceCommandInput } from '../src/command.js'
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

function bindingManager(
  store: ControllerFeishuBindingStore,
  subprocess: NotifySubprocessRuntime | undefined,
  overrides: Partial<ControllerFeishuBindingManagementOptions> = {},
): ReturnType<typeof createControllerFeishuBindingManagement> {
  return createControllerFeishuBindingManagement({
    store,
    profile: PROFILE,
    controllerSessionId: 'controller-1',
    command: 'lark-cli-test',
    now: () => NOW,
    ...(subprocess === undefined ? {} : { subprocess }),
    ...overrides,
  })
}

function isBindingError(code: string): (error: unknown) => boolean {
  return error => error instanceof ControllerFeishuBindingError && error.code === code
}


test('binding status returns the current binding and only the dedicated bot owner p2p candidates', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    const subprocess = discoverySubprocess([
      p2pChat(CHAT),
      p2pChat('oc_group', { chat_mode: 'group' }),
      p2pChat('oc_other_bot', { p2p_target_id: OTHER_BOT }),
      p2pChat('oc_person', { p2p_target_type: 'user', p2p_target_id: 'ou_person' }),
    ])
    const manager = bindingManager(store, subprocess)

    const unset = await manager.status({ sessionId: 'controller-1' })
    assert.equal(unset.action, 'controller-feishu-binding-status')
    assert.equal(unset.bound, false)
    assert.equal(unset.state, 'unset')
    assert.equal(unset.binding, undefined)
    assert.match(unset.unboundReason ?? '', /No controller Feishu binding/)
    assert.deepEqual(unset.candidates, [{ chatId: CHAT, name: 'Dedicated bot' }],
      'status already lists the dedicated bot owner p2p candidates before any binding exists')

    await store.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })
    const status = await manager.status({ sessionId: 'controller-1' })
    assert.equal(status.bound, true)
    assert.equal(status.state, 'bound')
    assert.deepEqual(status.binding, {
      chatId: CHAT,
      profile: PROFILE,
      botOpenId: BOT,
      source: 'manual',
      boundAt: NOW,
    })
    assert.equal(status.profile, PROFILE)
    assert.equal(status.botOpenId, BOT)
    assert.deepEqual(status.candidates, [{ chatId: CHAT, name: 'Dedicated bot' }],
      'groups, other bots and user p2p chats are filtered out of the candidate list')
    assert.equal(status.candidatesError, undefined)
    assert.match(status.message, /oc_owner_p2p/)
    assert.match(status.message, /Candidates: oc_owner_p2p/)

    // A binding saved for another dedicated-bot profile is not usable here.
    const otherProfile = await bindingManager(store, subprocess, { profile: 'another-bot' })
      .status({ sessionId: 'controller-1' })
    assert.equal(otherProfile.bound, false)
    assert.equal(otherProfile.state, 'bound')
    assert.equal(otherProfile.binding, undefined)
    assert.match(otherProfile.unboundReason ?? '', /another-bot/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('binding bind persists the chosen candidate chatId and a rebind replaces the previous target', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    const second = p2pChat('oc_second_p2p', { name: 'Second chat' })
    const manager = bindingManager(store, discoverySubprocess([p2pChat(CHAT), second]))

    const bound = await manager.bind({ sessionId: 'controller-1', chatId: 'oc_second_p2p' })
    assert.equal(bound.action, 'controller-feishu-binding-bind')
    assert.equal(bound.bound, true)
    assert.equal(bound.state, 'bound')
    assert.deepEqual(bound.binding, {
      chatId: 'oc_second_p2p',
      profile: PROFILE,
      botOpenId: BOT,
      source: 'manual',
      boundAt: NOW,
    })
    assert.deepEqual(bound.candidates.map(candidate => candidate.chatId), [CHAT, 'oc_second_p2p'])
    assert.equal(bound.botOpenId, BOT)

    const persisted = await new ControllerFeishuBindingStore(file).read()
    assert.equal(persisted?.status, 'bound')
    if (persisted?.status === 'bound') {
      assert.equal(persisted.binding.conversation.chatId, 'oc_second_p2p')
      assert.equal(persisted.binding.source, 'manual')
    }

    const rebound = await manager.bind({ sessionId: 'controller-1', chatId: CHAT })
    assert.equal(rebound.binding.chatId, CHAT, 'rebind replaces the previously bound chat')
    const reread = await new ControllerFeishuBindingStore(file).read()
    assert.equal(reread?.status, 'bound')
    if (reread?.status === 'bound') assert.equal(reread.binding.conversation.chatId, CHAT)

    const status = await manager.status({ sessionId: 'controller-1' })
    assert.equal(status.bound, true)
    assert.equal(status.binding?.chatId, CHAT)

    // A group chat is not a candidate even if it is in the raw chat list.
    const withGroup = bindingManager(store, discoverySubprocess([
      p2pChat(CHAT),
      p2pChat('oc_group', { chat_mode: 'group' }),
    ]))
    await assert.rejects(
      () => withGroup.bind({ sessionId: 'controller-1', chatId: 'oc_group' }),
      isBindingError('candidate-not-found'),
    )
    const afterRefusal = await new ControllerFeishuBindingStore(file).read()
    assert.equal(afterRefusal?.status, 'bound')
    if (afterRefusal?.status === 'bound') assert.equal(afterRefusal.binding.conversation.chatId, CHAT,
      'a refused chatId leaves the previous binding untouched')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('binding unbind saves the explicit unbound marker and a restart keeps it unbound', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    await store.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })
    const manager = bindingManager(store, discoverySubprocess([p2pChat(CHAT)]))

    const unbound = await manager.unbind({ sessionId: 'controller-1' })
    assert.equal(unbound.action, 'controller-feishu-binding-unbind')
    assert.equal(unbound.bound, false)
    assert.equal(unbound.state, 'unbound')
    assert.equal(unbound.unboundAt, NOW)

    const onDisk = await new ControllerFeishuBindingStore(file).read()
    assert.equal(onDisk?.status, 'unbound')
    assert.equal(onDisk?.role, 'controller')

    const restartSubprocess = discoverySubprocess([p2pChat(CHAT)])
    const restarted = await initializeControllerFeishuBinding({
      store: new ControllerFeishuBindingStore(file),
      profile: PROFILE,
      subprocess: restartSubprocess,
    })
    assert.equal(restarted.status, 'already-unbound')
    assert.equal(restartSubprocess.spawns.length, 0, 'an explicit unbind is not re-discovered after a restart')

    const status = await bindingManager(
      new ControllerFeishuBindingStore(file),
      discoverySubprocess([p2pChat(CHAT)]),
    ).status({ sessionId: 'controller-1' })
    assert.equal(status.bound, false)
    assert.equal(status.state, 'unbound')
    assert.equal(status.binding, undefined)
    assert.match(status.unboundReason ?? '', /explicitly unbound/)
    assert.deepEqual(status.candidates, [{ chatId: CHAT, name: 'Dedicated bot' }],
      'status still lists candidates after an unbind so the panel can offer a rebind')

    const rebound = await bindingManager(
      new ControllerFeishuBindingStore(file),
      discoverySubprocess([p2pChat(CHAT)]),
    ).bind({ sessionId: 'controller-1', chatId: CHAT })
    assert.equal(rebound.binding.chatId, CHAT, 'an explicit bind after an unbind is allowed again')
    assert.equal((await new ControllerFeishuBindingStore(file).read())?.status, 'bound')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('binding management refuses non-controller Sessions and subagent human-command claims', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    await store.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })
    const before = await readFile(file, 'utf8')
    const subprocess = discoverySubprocess([p2pChat(CHAT)])
    const manager = bindingManager(store, subprocess)

    await assert.rejects(() => manager.status({ sessionId: 'domain-lead-1' }), isBindingError('not-main-session'))
    await assert.rejects(
      () => manager.bind({ sessionId: 'domain-lead-1', chatId: CHAT }),
      isBindingError('not-main-session'),
    )
    await assert.rejects(() => manager.unbind({ sessionId: 'domain-lead-1' }), isBindingError('not-main-session'))
    assert.equal(subprocess.spawns.length, 0, 'a refused Session spawns no lark-cli discovery')

    // The controller Session comes from a fresh read: a rebuilt controller
    // leaves the old Session with no access.
    let controller = 'controller-1'
    const dynamic = bindingManager(store, subprocess, { controllerSessionId: () => controller })
    await dynamic.status({ sessionId: 'controller-1' })
    controller = 'controller-2'
    await assert.rejects(() => dynamic.status({ sessionId: 'controller-1' }), isBindingError('not-main-session'))
    const allowed = await dynamic.status({ sessionId: 'controller-2' })
    assert.equal(allowed.bound, true)

    const spawnsBefore = subprocess.spawns.length
    await assert.rejects(
      () => dynamic.status({ sessionId: 'controller-2', callerOrigin: 'subagent' }),
      isBindingError('not-human-source'),
    )
    await assert.rejects(
      () => dynamic.bind({ sessionId: 'controller-2', chatId: CHAT, callerOrigin: 'subagent' }),
      isBindingError('not-human-source'),
    )
    await assert.rejects(
      () => dynamic.unbind({ sessionId: 'controller-2', callerOrigin: 'subagent' }),
      isBindingError('not-human-source'),
    )
    assert.equal(subprocess.spawns.length, spawnsBefore, 'a subagent claim never spawns discovery')

    // No durable controller Session at all is also refused.
    const noController = bindingManager(store, subprocess, { controllerSessionId: '' })
    await assert.rejects(() => noController.status({ sessionId: 'controller-1' }), isBindingError('not-main-session'))

    assert.equal(await readFile(file, 'utf8'), before, 'refused calls never change the persisted binding')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('binding management reports lark-cli failures readably and never changes the binding', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    await store.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })
    const before = await readFile(file, 'utf8')

    const failing = new FakeSubprocess(() => ({ stderr: 'not logged in', exitCode: 1 }))
    const manager = bindingManager(store, failing)

    const status = await manager.status({ sessionId: 'controller-1' })
    assert.equal(status.bound, true, 'the current binding is still shown when candidates fail')
    assert.equal(status.binding?.chatId, CHAT)
    assert.deepEqual(status.candidates, [])
    assert.equal(status.candidatesError?.code, 'command-failed')
    assert.match(status.candidatesError?.message ?? '', /not logged in/)
    assert.match(status.message, /Candidates unavailable/)

    await assert.rejects(
      () => manager.bind({ sessionId: 'controller-1', chatId: CHAT }),
      (error: unknown) => error instanceof ControllerFeishuBindingError
        && error.code === 'discovery-failed' && /not logged in/.test(error.message),
    )
    assert.equal(await readFile(file, 'utf8'), before, 'a failed discovery writes nothing')

    const missing = {
      spawn: () => {
        throw Object.assign(new Error('spawn lark-cli MIA ENOENT'), { code: 'ENOENT' })
      },
    } as unknown as NotifySubprocessRuntime
    const missingStatus = await bindingManager(store, missing).status({ sessionId: 'controller-1' })
    assert.equal(missingStatus.candidatesError?.code, 'command-not-found')
    assert.equal(missingStatus.bound, true)
    await assert.rejects(
      () => bindingManager(store, missing).bind({ sessionId: 'controller-1', chatId: CHAT }),
      isBindingError('discovery-failed'),
    )

    const noSubprocess = await bindingManager(store, undefined).status({ sessionId: 'controller-1' })
    assert.equal(noSubprocess.candidatesError?.code, 'subprocess-unavailable')
    assert.match(noSubprocess.candidatesError?.message ?? '', /subprocess/i)

    const noProfile = bindingManager(store, failing, { profile: '   ' })
    const noProfileStatus = await noProfile.status({ sessionId: 'controller-1' })
    assert.equal(noProfileStatus.bound, false, 'an unconfigured dedicated-bot profile leaves the binding unusable')
    assert.equal(noProfileStatus.binding, undefined)
    assert.equal(noProfileStatus.candidatesError?.code, 'profile-unconfigured')
    assert.match(noProfileStatus.candidatesError?.message ?? '', /profile/)
    await assert.rejects(
      () => noProfile.bind({ sessionId: 'controller-1', chatId: CHAT }),
      isBindingError('profile-unconfigured'),
    )
    assert.equal(await readFile(file, 'utf8'), before, 'no path changes the binding on failure')

    await assert.rejects(
      () => manager.bind({ sessionId: 'controller-1', chatId: '   ' }),
      (error: unknown) => error instanceof ControllerFeishuBindingError && error.code === 'invalid-request',
    )
    assert.equal(await readFile(file, 'utf8'), before)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('owner-settings binding path needs no caller Session, refuses bind without a controller and keeps the command gate intact', async () => {
  const { root, file } = await tempFile()
  try {
    const store = new ControllerFeishuBindingStore(file)
    await store.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })
    const before = await readFile(file, 'utf8')
    const subprocess = discoverySubprocess([p2pChat(CHAT)])

    // No caller Session: the owner-settings path still reads the persisted
    // binding and the dedicated-bot owner p2p candidates for the current role.
    const owner = createControllerFeishuBindingOwnerSettings({
      store,
      profile: PROFILE,
      controllerSessionId: 'controller-1',
      command: 'lark-cli-test',
      now: () => NOW,
      subprocess,
    })
    const status = await owner.status()
    assert.equal(status.action, 'controller-feishu-binding-status')
    assert.equal(status.bound, true)
    assert.equal(status.state, 'bound')
    assert.equal(status.binding?.chatId, CHAT)
    assert.equal(status.controllerAvailable, true)
    assert.equal(status.controllerSessionId, 'controller-1')
    assert.deepEqual(status.candidates, [{ chatId: CHAT, name: 'Dedicated bot' }])

    // A new owner-settings instance (restart) rebinds / unbinds the same file.
    const restarted = createControllerFeishuBindingOwnerSettings({
      store: new ControllerFeishuBindingStore(file),
      profile: PROFILE,
      controllerSessionId: 'controller-1',
      command: 'lark-cli-test',
      now: () => NOW,
      subprocess: discoverySubprocess([p2pChat(CHAT)]),
    })
    const rebound = await restarted.bind({ chatId: CHAT })
    assert.equal(rebound.binding.chatId, CHAT)
    assert.equal(rebound.binding.source, 'manual')
    const unbound = await restarted.unbind()
    assert.equal(unbound.state, 'unbound')
    assert.equal((await new ControllerFeishuBindingStore(file).read())?.status, 'unbound')

    // Without a current controller: status stays readable, bind is refused
    // before any discovery or write, unbind still writes explicit unbound.
    await store.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })
    const boundBefore = await readFile(file, 'utf8')
    const noControllerSubprocess = discoverySubprocess([p2pChat(CHAT)])
    const noController = createControllerFeishuBindingOwnerSettings({
      store,
      profile: PROFILE,
      controllerSessionId: async () => undefined,
      command: 'lark-cli-test',
      now: () => NOW,
      subprocess: noControllerSubprocess,
    })
    const readable = await noController.status()
    assert.equal(readable.controllerAvailable, false)
    assert.equal(readable.controllerSessionId, undefined)
    assert.equal(readable.state, 'bound')
    assert.equal(readable.binding?.chatId, CHAT)
    assert.match(readable.message, /No current Portfolio Controller is recorded/)
    const spawnsBefore = noControllerSubprocess.spawns.length
    await assert.rejects(
      () => noController.bind({ chatId: CHAT }),
      isBindingError('no-current-controller'),
    )
    assert.equal(noControllerSubprocess.spawns.length, spawnsBefore,
      'owner bind without a controller spawns no discovery')
    assert.equal(await readFile(file, 'utf8'), boundBefore,
      'owner bind without a controller leaves the binding unchanged')
    const explicitUnbound = await noController.unbind()
    assert.equal(explicitUnbound.state, 'unbound')
    assert.equal((await new ControllerFeishuBindingStore(file).read())?.status, 'unbound')

    // The existing controller-session command path is unchanged: a
    // non-controller Session and a subagent claim are still refused, and no
    // durable controller Session is still not-main-session (not the new code).
    await store.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })
    const commandSubprocess = discoverySubprocess([p2pChat(CHAT)])
    const command = bindingManager(store, commandSubprocess)
    await assert.rejects(() => command.status({ sessionId: 'domain-lead-1' }), isBindingError('not-main-session'))
    await assert.rejects(
      () => command.bind({ sessionId: 'controller-1', chatId: CHAT, callerOrigin: 'subagent' }),
      isBindingError('not-human-source'),
    )
    const commandNoController = bindingManager(store, commandSubprocess, { controllerSessionId: '' })
    await assert.rejects(
      () => commandNoController.status({ sessionId: 'controller-1' }),
      isBindingError('not-main-session'),
    )
    await assert.rejects(
      () => commandNoController.bind({ sessionId: 'controller-1', chatId: CHAT }),
      isBindingError('not-main-session'),
    )
    assert.equal(commandSubprocess.spawns.length, 0, 'refused command Sessions still spawn no discovery')
    assert.equal(await readFile(file, 'utf8'), boundBefore,
      'refused command calls leave the binding unchanged')

    // The command path's payload shape gained no owner-only field.
    const commandStatus = await command.status({ sessionId: 'controller-1' })
    assert.equal('controllerAvailable' in commandStatus, false)
    assert.equal('controllerSessionId' in commandStatus, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('superagent-workspace command grammar accepts only the three binding actions and their chatId shape', () => {
  assert.deepEqual(
    parseWorkspaceCommandInput(JSON.stringify({ action: 'controller-feishu-binding-status' })),
    { action: 'controller-feishu-binding-status' },
  )
  assert.deepEqual(
    parseWorkspaceCommandInput(JSON.stringify({ action: 'controller-feishu-binding-bind', chatId: CHAT })),
    { action: 'controller-feishu-binding-bind', chatId: CHAT },
  )
  assert.deepEqual(
    parseWorkspaceCommandInput(JSON.stringify({ action: 'controller-feishu-binding-unbind' })),
    { action: 'controller-feishu-binding-unbind' },
  )

  assert.throws(
    () => parseWorkspaceCommandInput(JSON.stringify({ action: 'controller-feishu-binding-bind' })),
    /chatId is required for controller-feishu-binding-bind/,
  )
  assert.throws(
    () => parseWorkspaceCommandInput(JSON.stringify({ action: 'controller-feishu-binding-status', chatId: CHAT })),
    /chatId is only supported for controller-feishu-binding-bind/,
  )
  assert.throws(
    () => parseWorkspaceCommandInput(JSON.stringify({ action: 'controller-feishu-binding-unbind', chatId: CHAT })),
    /chatId is only supported for controller-feishu-binding-bind/,
  )
  assert.throws(
    () => parseWorkspaceCommandInput(JSON.stringify({ action: 'controller-feishu-binding-bind', chatId: CHAT, threadId: 'omt_1' })),
    /accepts only chatId/,
  )
  assert.throws(
    () => parseWorkspaceCommandInput(JSON.stringify({ action: 'controller-feishu-binding-status', workspace: '/tmp/w' })),
    /accepts only chatId/,
  )
  assert.throws(
    () => parseWorkspaceCommandInput(JSON.stringify({ action: 'controller-feishu-binding-bind', chatId: '   ' })),
    /chatId must be a non-empty string/,
  )
})
