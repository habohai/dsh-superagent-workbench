/**
 * Real Host acceptance for controller-feishu-channel/01.
 *
 * The Host is booted with the dedicated-bot `notify.larkCli.profile`
 * configured and a fake lark-cli that answers the dedicated bot lookup and the
 * owner p2p list. On the first start the Workbench writes its own controller
 * Feishu binding; notification target resolution then uses that binding (not a
 * habo-assistant gateway state). A restart keeps the persisted binding without
 * re-discovering it, and an explicit unbind is remembered across the next
 * restart instead of restoring the old binding.
 */

import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callPanel, callTool } from './helpers/workspace-fixture.mjs'

const ROOT = process.cwd()
const load = name => import(pathToFileURL(join(ROOT, 'lib', name)).href)

const PROFILE = 'free-bot'
const BOT_OPEN_ID = 'ou_host_dedicated_bot'
const CHAT_ID = 'oc_host_controller_p2p'
const SECOND_CHAT_ID = 'oc_host_controller_p2p_2'
const HABO_CHAT_ID = 'oc_host_habo_gateway_p2p'
const CONTROLLER_ID = 'controller-binding-host-controller'
const CONTROLLER_ID_2 = 'controller-binding-host-controller-2'
const CONTROLLER_ID_3 = 'controller-binding-host-controller-3'
const DL_ID = 'controller-binding-host-domain-lead'
const FEATURE = 'demo'
const NOW = '2026-12-30T00:00:00.000Z'

function flagValue(argv, flag) {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

async function readInvocations(logPath) {
  try {
    const text = await readFile(logPath, 'utf8')
    return text.split('\n').filter(Boolean).map(line => JSON.parse(line).args)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

/**
 * Binding discovery is the bot-identity lookup plus the owner-p2p chat list.
 * The controller inbound channel also runs `lark-cli event consume` against the
 * same binary; those calls (and their reconnects) are not discovery and must
 * not change the binding-call counts.
 */
async function readDiscoveryInvocations(logPath) {
  const invocations = await readInvocations(logPath)
  return invocations.filter(argv => (
    argv.includes('/open-apis/bot/v3/info') || argv.includes('+chat-list')
  ))
}

/** A fake lark-cli that answers bot lookup and returns one valid + two refused chats. */
async function installFakeLarkCli(home) {
  const scriptDir = await mkdtemp(join(home, 'fake-lark-'))
  const logPath = join(scriptDir, 'invocations.jsonl')
  const scriptPath = join(scriptDir, 'lark-cli.mjs')
  await writeFile(scriptPath, [
    '#!/usr/bin/env node',
    "import { appendFileSync } from 'node:fs'",
    `const logPath = ${JSON.stringify(logPath)}`,
    'const args = process.argv.slice(2)',
    'appendFileSync(logPath, JSON.stringify({ args }) + "\\n")',
    `const botOpenId = ${JSON.stringify(BOT_OPEN_ID)}`,
    `const chatId = ${JSON.stringify(CHAT_ID)}`,
    `const haboChatId = ${JSON.stringify(HABO_CHAT_ID)}`,
    "if (args.includes('/open-apis/bot/v3/info')) {",
    "  process.stdout.write(JSON.stringify({ ok: true, identity: 'bot', data: { open_id: botOpenId } }))",
    "} else if (args.includes('+chat-list')) {",
    "  process.stdout.write(JSON.stringify({ ok: true, identity: 'user', data: { has_more: false, chats: [",
    "    { chat_id: chatId, chat_mode: 'p2p', chat_status: 'normal', name: 'Dedicated bot', p2p_target_type: 'bot', p2p_target_id: botOpenId },",
    "    { chat_id: 'oc_host_group', chat_mode: 'group', chat_status: 'normal', name: 'A group', p2p_target_type: 'bot', p2p_target_id: botOpenId },",
    "    { chat_id: haboChatId, chat_mode: 'p2p', chat_status: 'normal', name: 'Main bot', p2p_target_type: 'bot', p2p_target_id: 'ou_host_other_bot' },",
    '  ] } }))',
    '} else if (args.includes(\'+threads-messages-list\')) {',
    "  process.stdout.write(JSON.stringify({ items: [{ message_id: 'om_host_e2e_latest' }] }))",
    '} else {',
    "  process.stdout.write(JSON.stringify({ ok: true }))",
    '}',
  ].join('\n') + '\n', 'utf8')
  await chmod(scriptPath, 0o755)
  return { scriptPath, logPath }
}

/** One Host home with a registered Workspace, controller and feature. */
async function seedHome(label) {
  const home = await mkdtemp(join(tmpdir(), `controller-feishu-${label}-`))
  const workspace = await realpath(await mkdir(join(home, 'workspace'), { recursive: true }).then(() => join(home, 'workspace')))
  await mkdir(join(workspace, '.scratch', FEATURE, 'issues'), { recursive: true })
  await writeFile(join(workspace, '.scratch', FEATURE, 'issues', '01-first.md'), [
    '# 01: first ticket',
    '',
    '**Status:** ready-for-agent',
    '**Execution:** blocked',
    '',
  ].join('\n'), 'utf8')
  const dataDir = join(home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(dataDir, 'portfolio-controller.json'), JSON.stringify({
    version: 1,
    controller: { sessionId: CONTROLLER_ID, name: 'portfolio-controller' },
  }), 'utf8')
  await writeFile(join(dataDir, 'workspaces.json'), JSON.stringify({
    version: 1,
    workspaces: {
      [workspace]: {
        root: workspace,
        title: 'controller binding host',
        initEligible: false,
        origin: 'imported',
        planningSessionId: DL_ID,
        createdAt: NOW,
        updatedAt: NOW,
      },
    },
  }), 'utf8')

  // Plant a habo-assistant gateway journal that would name a different p2p
  // chat for the same controller Session. The Workbench-owned binding must
  // never consult it: notification target resolution uses the own binding.
  const gatewayDir = join(home, 'feishu-bot')
  await mkdir(gatewayDir, { recursive: true })
  await writeFile(join(gatewayDir, 'binding-state.v2.jsonl'), `${JSON.stringify({
    botId: 'ou_host_habo_gateway_bot',
    op: 'bind',
    key: HABO_CHAT_ID,
    chatId: HABO_CHAT_ID,
    sessionId: CONTROLLER_ID,
    source: 'manual',
    at: 1,
    state: 'active',
  })}\n`, 'utf8')
  await writeFile(join(gatewayDir, 'chats.json'), JSON.stringify({ [HABO_CHAT_ID]: { kind: 'p2p' } }), 'utf8')

  return { home, workspace, dataDir, gatewayDir }
}

async function bootHost(home, scriptPath, profile = PROFILE, keepHome = false) {
  return openRealHost({
    bundle: true,
    home,
    keepHome,
    extraPatch: `- id: superagent-workbench
  config:
    notify:
      larkCli:
        transport: lark-cli
        command: ${JSON.stringify(scriptPath)}
        profile: ${JSON.stringify(profile)}
        chatAllowlist:
          - ${CHAT_ID}
`,
  })
}

async function createAgents(ctx, workspace) {
  const controllerHandle = await ctx.agents.create({
    sessionId: CONTROLLER_ID,
    meta: { cwd: workspace },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  const dlHandle = await ctx.agents.create({
    sessionId: DL_ID,
    meta: { cwd: workspace },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  return { controllerHandle, dlHandle }
}

function bindingFile(dataDir) {
  return join(dataDir, 'controller-feishu-binding.json')
}

async function setControllerSession(dataDir, sessionId) {
  await writeFile(join(dataDir, 'portfolio-controller.json'), JSON.stringify({
    version: 1,
    controller: { sessionId, name: 'portfolio-controller' },
  }), 'utf8')
}

async function createControllerAgent(ctx, workspace, sessionId) {
  return ctx.agents.create({
    sessionId,
    meta: { cwd: workspace },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
}

async function notifyStatus(ctx, agent, workspace, feature) {
  return callPanel(ctx, agent, {
    action: 'notify-status',
    workspace,
    ...(feature === undefined ? {} : { feature }),
  })
}

/** One dedicated-bot owner p2p chat record in the fake lark-cli chat list. */
function p2pChatRecord(chatId, name = 'Dedicated bot') {
  return {
    chat_id: chatId,
    chat_mode: 'p2p',
    chat_status: 'normal',
    name,
    p2p_target_type: 'bot',
    p2p_target_id: BOT_OPEN_ID,
  }
}

/**
 * A fake lark-cli whose owner p2p chat list can change between command calls.
 * The chat list is read from a JSON file so a Host test can add a second
 * dedicated-bot owner p2p candidate before a rebind.
 */
async function installDynamicFakeLarkCli(home, chats) {
  const scriptDir = await mkdtemp(join(home, 'fake-lark-dynamic-'))
  const logPath = join(scriptDir, 'invocations.jsonl')
  const chatsPath = join(scriptDir, 'chats.json')
  const scriptPath = join(scriptDir, 'lark-cli.mjs')
  await writeFile(chatsPath, JSON.stringify(chats), 'utf8')
  await writeFile(scriptPath, [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync } from 'node:fs'",
    `const logPath = ${JSON.stringify(logPath)}`,
    `const chatsPath = ${JSON.stringify(chatsPath)}`,
    'const args = process.argv.slice(2)',
    'appendFileSync(logPath, JSON.stringify({ args }) + "\\n")',
    `const botOpenId = ${JSON.stringify(BOT_OPEN_ID)}`,
    "if (args.includes('/open-apis/bot/v3/info')) {",
    "  process.stdout.write(JSON.stringify({ ok: true, identity: 'bot', data: { open_id: botOpenId } }))",
    "} else if (args.includes('+chat-list')) {",
    "  const chats = JSON.parse(readFileSync(chatsPath, 'utf8'))",
    "  process.stdout.write(JSON.stringify({ ok: true, identity: 'user', data: { has_more: false, chats } }))",
    '} else {',
    "  process.stdout.write(JSON.stringify({ ok: true }))",
    '}',
  ].join('\n') + '\n', 'utf8')
  await chmod(scriptPath, 0o755)
  return { scriptPath, logPath, chatsPath }
}

test('a real Host seeds the own controller binding from the dedicated bot owner p2p and resolves the notification target from it', async () => {
  const fixture = await seedHome('seed')
  const fake = await installFakeLarkCli(fixture.home)
  const host = await bootHost(fixture.home, fake.scriptPath)
  try {
    const state = JSON.parse(await readFile(bindingFile(fixture.dataDir), 'utf8'))
    assert.equal(state.version, 1)
    assert.equal(state.role, 'controller')
    assert.equal(state.status, 'bound')
    assert.equal(state.binding.kind, 'p2p')
    assert.deepEqual(state.binding.conversation, { chatId: CHAT_ID })
    assert.equal(state.binding.profile, PROFILE)
    assert.equal(state.binding.botOpenId, BOT_OPEN_ID)
    assert.equal(state.binding.source, 'initial')

    const invocations = await readDiscoveryInvocations(fake.logPath)
    assert.equal(invocations.length, 2, 'startup discovery only runs the bot lookup and the p2p list')
    assert.ok(invocations[0].includes('/open-apis/bot/v3/info'))
    assert.equal(flagValue(invocations[0], '--profile'), PROFILE)
    assert.equal(flagValue(invocations[0], '--as'), 'bot')
    assert.ok(invocations[1].includes('+chat-list'))
    assert.equal(flagValue(invocations[1], '--profile'), PROFILE)
    assert.equal(flagValue(invocations[1], '--as'), 'user')

    assert.equal(host.ctx.tools.get('feishu_send_to_chat'), undefined, 'no habo gateway tool exists in this Host')
    assert.notDeepEqual(state.binding.conversation, { chatId: HABO_CHAT_ID },
      'the planted habo gateway journal is never the notification target')

    const { controllerHandle, dlHandle } = await createAgents(host.ctx, fixture.workspace)
    try {
      const before = await notifyStatus(host.ctx, controllerHandle.agent, fixture.workspace, FEATURE)
      assert.equal(before.ok, true, before.text)
      assert.equal(before.value.bound, true)
      assert.deepEqual(before.value.target, {
        sessionId: CONTROLLER_ID,
        conversation: { chatId: CHAT_ID },
      })
      assert.deepEqual(before.value.subscriptions, [])

      const on = await callTool(host.ctx, dlHandle.agent, 'superagent_notify', {
        action: 'on',
        feature: FEATURE,
        by: 'human',
      })
      assert.equal(on.isError, false, on.text)
      assert.equal(on.result.value.subscription.chatId, CHAT_ID)
      assert.equal(on.result.value.subscription.by, 'human')

      const status = await notifyStatus(host.ctx, dlHandle.agent, fixture.workspace, FEATURE)
      assert.equal(status.ok, true, status.text)
      assert.equal(status.value.bound, true)
      assert.deepEqual(status.value.target, {
        sessionId: CONTROLLER_ID,
        conversation: { chatId: CHAT_ID },
      })
      assert.equal(status.value.subscriptions.length, 1)
      assert.equal(status.value.subscriptions[0].chatId, CHAT_ID)

      const stored = JSON.parse(await readFile(join(fixture.dataDir, 'notifications.json'), 'utf8'))
      assert.equal(stored.subscriptions[0].chatId, CHAT_ID)
    } finally {
      await dlHandle.dispose()
      await controllerHandle.dispose()
    }
  } finally {
    await host.close()
    await rm(fixture.home, { recursive: true, force: true })
  }
})

test('a restart keeps the own binding without rediscovery and an explicit unbind survives the next restart', async () => {
  const fixture = await seedHome('restart')
  const fake = await installFakeLarkCli(fixture.home)

  let host = await bootHost(fixture.home, fake.scriptPath, PROFILE, true)
  try {
    assert.equal((await readDiscoveryInvocations(fake.logPath)).length, 2, 'the first boot discovered the owner p2p')
    const seeded = await readFile(bindingFile(fixture.dataDir), 'utf8')
    assert.equal(JSON.parse(seeded).status, 'bound')
  } finally {
    await host.close()
  }

  // Restart, with a rebuilt controller Session id: the persisted binding is
  // reused for the controller role and discovery is not called again.
  await setControllerSession(fixture.dataDir, CONTROLLER_ID_2)
  host = await bootHost(fixture.home, fake.scriptPath, PROFILE, true)
  try {
    assert.equal((await readDiscoveryInvocations(fake.logPath)).length, 2, 'a restart does not rediscover the binding')
    const controllerHandle = await createControllerAgent(host.ctx, fixture.workspace, CONTROLLER_ID_2)
    try {
      const status = await notifyStatus(host.ctx, controllerHandle.agent, fixture.workspace, FEATURE)
      assert.equal(status.ok, true, status.text)
      assert.equal(status.value.bound, true)
      assert.equal(status.value.target.sessionId, CONTROLLER_ID_2)
      assert.equal(status.value.target.conversation.chatId, CHAT_ID)
    } finally {
      await controllerHandle.dispose()
    }

    const binding = await load('controller-feishu-binding.js')
    const store = new binding.ControllerFeishuBindingStore(bindingFile(fixture.dataDir))
    const unbound = await store.unbind(NOW)
    assert.equal(unbound.status, 'unbound')
    assert.equal(JSON.parse(await readFile(bindingFile(fixture.dataDir), 'utf8')).status, 'unbound')
  } finally {
    await host.close()
  }

  // Restart after the explicit unbind: it stays unbound and does not restore
  // the old owner p2p even though the dedicated bot can still discover it.
  await setControllerSession(fixture.dataDir, CONTROLLER_ID_3)
  host = await bootHost(fixture.home, fake.scriptPath)
  try {
    assert.equal((await readDiscoveryInvocations(fake.logPath)).length, 2, 'an unbind blocks the automatic restore discovery')
    const state = JSON.parse(await readFile(bindingFile(fixture.dataDir), 'utf8'))
    assert.equal(state.status, 'unbound')

    const controllerHandle = await createControllerAgent(host.ctx, fixture.workspace, CONTROLLER_ID_3)
    try {
      const status = await notifyStatus(host.ctx, controllerHandle.agent, fixture.workspace, FEATURE)
      assert.equal(status.ok, true, status.text)
      assert.equal(status.value.bound, false)
      assert.equal(status.value.target, undefined)
      assert.equal(typeof status.value.unboundReason?.message, 'string')

      const refused = await callPanel(host.ctx, controllerHandle.agent, {
        action: 'notify-on',
        workspace: fixture.workspace,
        feature: FEATURE,
      })
      assert.equal(refused.ok, false)
      assert.match(refused.text, /unbound|not bound/iu)
    } finally {
      await controllerHandle.dispose()
    }
  } finally {
    await host.close()
    await rm(fixture.home, { recursive: true, force: true })
  }
})

test('without a dedicated-bot profile a real Host starts no discovery and stays unbound', async () => {
  const fixture = await seedHome('no-profile')
  const fake = await installFakeLarkCli(fixture.home)
  const host = await bootHost(fixture.home, fake.scriptPath, '')
  try {
    assert.equal((await readInvocations(fake.logPath)).length, 0, 'an empty profile never spawns discovery')
    await assert.rejects(readFile(bindingFile(fixture.dataDir), 'utf8'), /ENOENT/,
      'no initial binding is produced without a dedicated-bot profile')

    const { controllerHandle } = await createAgents(host.ctx, fixture.workspace)
    try {
      const status = await notifyStatus(host.ctx, controllerHandle.agent, fixture.workspace, FEATURE)
      assert.equal(status.ok, true, status.text)
      assert.equal(status.value.bound, false)
    } finally {
      await controllerHandle.dispose()
    }
  } finally {
    await host.close()
    await rm(fixture.home, { recursive: true, force: true })
  }
})

test('a real Host serves controller Feishu binding status, bind, rebind and unbind through superagent-workspace', async () => {
  const fixture = await seedHome('manage')
  const fake = await installDynamicFakeLarkCli(fixture.home, [p2pChatRecord(CHAT_ID)])
  let host = await bootHost(fixture.home, fake.scriptPath, PROFILE, true)
  try {
    assert.equal((await readDiscoveryInvocations(fake.logPath)).length, 2, 'the first boot seeded the binding from the dedicated bot owner p2p')
    const { controllerHandle, dlHandle } = await createAgents(host.ctx, fixture.workspace)
    try {
      // The model-facing workspace tool does not expose the binding actions:
      // only the human superagent-workspace command can read or change them.
      const workspaceTool = host.ctx.tools.get('superagent_workspace')
      const toolActions = workspaceTool.parameters.properties.action.enum
      for (const action of [
        'controller-feishu-binding-status',
        'controller-feishu-binding-bind',
        'controller-feishu-binding-unbind',
      ]) {
        assert.equal(toolActions.includes(action), false, `${action} is not a model-facing tool action`)
      }

      const status = await callPanel(host.ctx, controllerHandle.agent, {
        action: 'controller-feishu-binding-status',
      })
      assert.equal(status.ok, true, status.text)
      assert.equal(status.value.action, 'controller-feishu-binding-status')
      assert.equal(status.value.bound, true)
      assert.equal(status.value.state, 'bound')
      assert.equal(status.value.binding.chatId, CHAT_ID)
      assert.equal(status.value.binding.profile, PROFILE)
      assert.equal(status.value.binding.botOpenId, BOT_OPEN_ID)
      assert.equal(status.value.binding.source, 'initial')
      assert.equal(status.value.profile, PROFILE)
      assert.deepEqual(status.value.candidates, [{ chatId: CHAT_ID, name: 'Dedicated bot' }])
      assert.equal(status.value.candidatesError, undefined)
      assert.equal((await readDiscoveryInvocations(fake.logPath)).length, 4, 'status discovers the dedicated bot p2p list')

      // A Domain Lead Session is not the controller: a readable refusal and
      // no lark-cli call, no write.
      const bindingBefore = await readFile(bindingFile(fixture.dataDir), 'utf8')
      const spawnsBeforeRefusal = (await readDiscoveryInvocations(fake.logPath)).length
      const refusedStatus = await callPanel(host.ctx, dlHandle.agent, {
        action: 'controller-feishu-binding-status',
      })
      assert.equal(refusedStatus.ok, false)
      assert.match(refusedStatus.text, /not-main-session/)
      const refusedBind = await callPanel(host.ctx, dlHandle.agent, {
        action: 'controller-feishu-binding-bind',
        chatId: CHAT_ID,
      })
      assert.equal(refusedBind.ok, false)
      assert.match(refusedBind.text, /not-main-session/)
      const refusedUnbind = await callPanel(host.ctx, dlHandle.agent, {
        action: 'controller-feishu-binding-unbind',
      })
      assert.equal(refusedUnbind.ok, false)
      assert.match(refusedUnbind.text, /not-main-session/)
      assert.equal(
        (await readDiscoveryInvocations(fake.logPath)).length,
        spawnsBeforeRefusal,
        'refused Sessions never spawn discovery',
      )
      assert.equal(await readFile(bindingFile(fixture.dataDir), 'utf8'), bindingBefore, 'refused Sessions never change the binding')

      // A chat that is not a dedicated-bot owner p2p candidate is refused.
      const refusedChat = await callPanel(host.ctx, controllerHandle.agent, {
        action: 'controller-feishu-binding-bind',
        chatId: 'oc_host_not_a_candidate',
      })
      assert.equal(refusedChat.ok, false)
      assert.match(refusedChat.text, /not an owner p2p chat/)
      assert.equal(await readFile(bindingFile(fixture.dataDir), 'utf8'), bindingBefore)

      const unbound = await callPanel(host.ctx, controllerHandle.agent, {
        action: 'controller-feishu-binding-unbind',
      })
      assert.equal(unbound.ok, true, unbound.text)
      assert.equal(unbound.value.action, 'controller-feishu-binding-unbind')
      assert.equal(unbound.value.bound, false)
      assert.equal(unbound.value.state, 'unbound')
      assert.equal(typeof unbound.value.unboundAt, 'string')
      const unboundState = JSON.parse(await readFile(bindingFile(fixture.dataDir), 'utf8'))
      assert.equal(unboundState.status, 'unbound')
      assert.equal(unboundState.role, 'controller')

      const afterUnbind = await callPanel(host.ctx, controllerHandle.agent, {
        action: 'controller-feishu-binding-status',
      })
      assert.equal(afterUnbind.ok, true, afterUnbind.text)
      assert.equal(afterUnbind.value.bound, false)
      assert.equal(afterUnbind.value.state, 'unbound')
      assert.equal(afterUnbind.value.binding, undefined)
      assert.match(afterUnbind.value.unboundReason, /explicitly unbound/)
      assert.deepEqual(afterUnbind.value.candidates, [{ chatId: CHAT_ID, name: 'Dedicated bot' }],
        'after an unbind the candidates are still listed so the panel can offer a rebind')

      // A second dedicated-bot owner p2p chat becomes a rebind candidate.
      await writeFile(fake.chatsPath, JSON.stringify([
        p2pChatRecord(CHAT_ID),
        p2pChatRecord(SECOND_CHAT_ID, 'Second dedicated bot chat'),
      ]), 'utf8')
      const twoCandidates = await callPanel(host.ctx, controllerHandle.agent, {
        action: 'controller-feishu-binding-status',
      })
      assert.equal(twoCandidates.ok, true, twoCandidates.text)
      assert.deepEqual(twoCandidates.value.candidates, [
        { chatId: CHAT_ID, name: 'Dedicated bot' },
        { chatId: SECOND_CHAT_ID, name: 'Second dedicated bot chat' },
      ])

      const rebound = await callPanel(host.ctx, controllerHandle.agent, {
        action: 'controller-feishu-binding-bind',
        chatId: SECOND_CHAT_ID,
      })
      assert.equal(rebound.ok, true, rebound.text)
      assert.equal(rebound.value.action, 'controller-feishu-binding-bind')
      assert.equal(rebound.value.bound, true)
      assert.equal(rebound.value.binding.chatId, SECOND_CHAT_ID)
      assert.equal(rebound.value.binding.profile, PROFILE)
      assert.equal(rebound.value.binding.source, 'manual')
      assert.equal(typeof rebound.value.binding.boundAt, 'string')
      const reboundState = JSON.parse(await readFile(bindingFile(fixture.dataDir), 'utf8'))
      assert.equal(reboundState.status, 'bound')
      assert.equal(reboundState.binding.conversation.chatId, SECOND_CHAT_ID)
      assert.equal(reboundState.binding.source, 'manual')
    } finally {
      await dlHandle.dispose()
      await controllerHandle.dispose()
    }

    const beforeRestart = (await readDiscoveryInvocations(fake.logPath)).length
    await host.close()
    await setControllerSession(fixture.dataDir, CONTROLLER_ID_2)
    host = await bootHost(fixture.home, fake.scriptPath, PROFILE, true)
    assert.equal((await readDiscoveryInvocations(fake.logPath)).length, beforeRestart,
      'a restart with a persisted binding does not rediscover the dedicated bot chats')
    const restartedController = await createControllerAgent(host.ctx, fixture.workspace, CONTROLLER_ID_2)
    try {
      const restartedStatus = await callPanel(host.ctx, restartedController.agent, {
        action: 'controller-feishu-binding-status',
      })
      assert.equal(restartedStatus.ok, true, restartedStatus.text)
      assert.equal(restartedStatus.value.bound, true)
      assert.equal(restartedStatus.value.binding.chatId, SECOND_CHAT_ID,
        'the rebind survives a Host restart')

      const unboundAgain = await callPanel(host.ctx, restartedController.agent, {
        action: 'controller-feishu-binding-unbind',
      })
      assert.equal(unboundAgain.ok, true, unboundAgain.text)
      assert.equal(JSON.parse(await readFile(bindingFile(fixture.dataDir), 'utf8')).status, 'unbound')
    } finally {
      await restartedController.dispose()
    }
    await host.close()
    await setControllerSession(fixture.dataDir, CONTROLLER_ID_3)
    host = await bootHost(fixture.home, fake.scriptPath, PROFILE, true)
    const afterUnbindRestart = await createControllerAgent(host.ctx, fixture.workspace, CONTROLLER_ID_3)
    try {
      assert.equal(JSON.parse(await readFile(bindingFile(fixture.dataDir), 'utf8')).status, 'unbound')
      const stillUnbound = await callPanel(host.ctx, afterUnbindRestart.agent, {
        action: 'controller-feishu-binding-status',
      })
      assert.equal(stillUnbound.ok, true, stillUnbound.text)
      assert.equal(stillUnbound.value.bound, false)
      assert.equal(stillUnbound.value.state, 'unbound')
    } finally {
      await afterUnbindRestart.dispose()
    }
  } finally {
    await host.close()
    await rm(fixture.home, { recursive: true, force: true })
  }
})

test('a real Host reports an unavailable lark-cli readably and keeps the binding until an explicit unbind', async () => {
  const fixture = await seedHome('manage-fail')
  const fake = await installDynamicFakeLarkCli(fixture.home, [p2pChatRecord(CHAT_ID)])
  let host = await bootHost(fixture.home, fake.scriptPath, PROFILE, true)
  try {
    assert.equal(JSON.parse(await readFile(bindingFile(fixture.dataDir), 'utf8')).status, 'bound')
  } finally {
    await host.close()
  }

  // Boot again with the dedicated-bot profile configured but a lark-cli that
  // does not exist: the persisted binding is still shown, discovery fails
  // readably, and a bind attempt changes nothing.
  const missingCommand = join(fixture.home, 'no-such-lark-cli')
  host = await bootHost(fixture.home, missingCommand, PROFILE, true)
  try {
    const controller = await createControllerAgent(host.ctx, fixture.workspace, CONTROLLER_ID)
    try {
      const bindingBefore = await readFile(bindingFile(fixture.dataDir), 'utf8')
      const status = await callPanel(host.ctx, controller.agent, {
        action: 'controller-feishu-binding-status',
      })
      assert.equal(status.ok, true, status.text)
      assert.equal(status.value.bound, true, 'the current binding is still readable when lark-cli is missing')
      assert.equal(status.value.binding.chatId, CHAT_ID)
      assert.deepEqual(status.value.candidates, [])
      assert.ok(
        status.value.candidatesError.code === 'command-not-found'
          || status.value.candidatesError.code === 'command-failed',
        `unexpected discovery failure code ${status.value.candidatesError.code}`,
      )
      assert.ok(status.value.candidatesError.message.length > 0, 'the discovery failure has a readable message')
      assert.match(status.value.message, /Candidates unavailable/)

      const failedBind = await callPanel(host.ctx, controller.agent, {
        action: 'controller-feishu-binding-bind',
        chatId: CHAT_ID,
      })
      assert.equal(failedBind.ok, false)
      assert.ok(failedBind.text.length > 0, 'the failed bind returns a readable error')
      assert.equal(await readFile(bindingFile(fixture.dataDir), 'utf8'), bindingBefore,
        'a bind failure never changes the persisted binding')

      const unbound = await callPanel(host.ctx, controller.agent, {
        action: 'controller-feishu-binding-unbind',
      })
      assert.equal(unbound.ok, true, unbound.text)
      assert.equal(unbound.value.state, 'unbound')
      assert.equal(JSON.parse(await readFile(bindingFile(fixture.dataDir), 'utf8')).status, 'unbound')
    } finally {
      await controller.dispose()
    }
  } finally {
    await host.close()
    await rm(fixture.home, { recursive: true, force: true })
  }
})

test('a real Host reports an unconfigured dedicated-bot profile and writes no binding', async () => {
  const fixture = await seedHome('manage-no-profile')
  const fake = await installDynamicFakeLarkCli(fixture.home, [p2pChatRecord(CHAT_ID)])
  const host = await bootHost(fixture.home, fake.scriptPath, '')
  try {
    const controller = await createControllerAgent(host.ctx, fixture.workspace, CONTROLLER_ID)
    try {
      const status = await callPanel(host.ctx, controller.agent, {
        action: 'controller-feishu-binding-status',
      })
      assert.equal(status.ok, true, status.text)
      assert.equal(status.value.bound, false)
      assert.equal(status.value.state, 'unset')
      assert.equal(status.value.candidatesError.code, 'profile-unconfigured')
      assert.match(status.value.candidatesError.message, /profile/)

      const failedBind = await callPanel(host.ctx, controller.agent, {
        action: 'controller-feishu-binding-bind',
        chatId: CHAT_ID,
      })
      assert.equal(failedBind.ok, false)
      assert.match(failedBind.text, /profile/)
      await assert.rejects(readFile(bindingFile(fixture.dataDir), 'utf8'), /ENOENT/,
        'no binding is written when the dedicated-bot profile is not configured')
      assert.equal((await readInvocations(fake.logPath)).length, 0, 'an unconfigured profile never spawns lark-cli')
    } finally {
      await controller.dispose()
    }
  } finally {
    await host.close()
    await rm(fixture.home, { recursive: true, force: true })
  }
})
