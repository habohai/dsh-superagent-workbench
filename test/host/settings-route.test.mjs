import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'

const SETTINGS_PATH = '/superagent-workbench/api/settings'
const PROFILE = 'settings-route-dedicated-bot'
const BOT = 'ou_settings_route_bot'
const CHAT = 'oc_owner_p2p'
const SECOND_CHAT = 'oc_second_p2p'
const CONTROLLER = 'settings-route-controller'
const OWNER = { 'x-test-principal': 'owner' }

const WEBSERVER_PATCH = `- insert:
    - id: webserver
      name: '@deepseek-ai/dsh-host-webserver'
      config:
        host: 127.0.0.1
        port: 0
`

/** The effective Config the test plugin is applied with; every block is custom. */
function pluginConfig(scriptPath) {
  return {
    worker: { maxConcurrent: 2, globalMaxConcurrent: 5, timeoutMs: 45_000 },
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
      larkCli: { transport: 'lark-cli', command: scriptPath, profile: PROFILE },
    },
    verify: {
      timing: 'closeout',
      repos: {
        app: { command: 'pnpm check:app', timeoutMs: 900_000 },
        docs: { command: 'pnpm check:docs', timeoutMs: 120_000 },
      },
    },
  }
}

/** The expected read-only snapshot for the Config above (schema defaults filled). */
const EXPECTED_DEPLOYMENT = {
  worker: { maxConcurrent: 2, globalMaxConcurrent: 5, timeoutMs: 45_000 },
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
      transport: 'lark-cli',
      command: null, // filled with the installed fake lark-cli path
      profile: PROFILE,
      chatAllowlist: [],
      cardCallbacks: false,
    },
  },
  verify: {
    timing: 'closeout',
    repos: {
      app: { command: 'pnpm check:app', timeoutMs: 900_000 },
      docs: { command: 'pnpm check:docs', timeoutMs: 120_000 },
    },
  },
}

/** A fake lark-cli that answers the dedicated-bot lookup and two owner p2p chats. */
async function installFakeLarkCli(home, options) {
  const dir = await mkdtemp(join(home, 'fake-lark-settings-route-'))
  const scriptPath = join(dir, 'lark-cli.mjs')
  const chats = options.chats.map(chat => ({
    chat_id: chat.chatId,
    chat_mode: 'p2p',
    chat_status: 'normal',
    name: chat.name,
    p2p_target_type: 'bot',
    p2p_target_id: options.botOpenId,
  }))
  await writeFile(scriptPath, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2)',
    `const botOpenId = ${JSON.stringify(options.botOpenId)}`,
    `const chats = ${JSON.stringify(chats)}`,
    "if (args.includes('/open-apis/bot/v3/info')) {",
    "  process.stdout.write(JSON.stringify({ ok: true, identity: 'bot', data: { open_id: botOpenId } }))",
    "} else if (args.includes('+chat-list')) {",
    "  process.stdout.write(JSON.stringify({ ok: true, identity: 'user', data: { has_more: false, chats } }))",
    '} else {',
    "  process.stdout.write(JSON.stringify({ ok: true }))",
    '}',
  ].join('\n') + '\n', 'utf8')
  await chmod(scriptPath, 0o755)
  return scriptPath
}

/**
 * Register a test-only authentication provider for the real Host connection.
 * No header means anonymous (no provider accepts); a header selects the Peer
 * the connection layer admits with that principal. The route itself still
 * decides whether the admitted principal may read or write.
 */
function installTestAuthProvider(ctx) {
  const peers = new Map()
  const peerFor = (kind) => {
    let peer = peers.get(kind)
    if (peer === undefined) {
      peer = ctx.connection.createPeer({ principal: { kind } })
      peers.set(kind, peer)
    }
    return peer
  }
  ctx.connection.authentication.register({
    authenticate(request) {
      const headers = request.headers
      const raw = headers instanceof Headers ? headers.get('x-test-principal') : headers['x-test-principal']
      const kind = Array.isArray(raw) ? raw[0] : raw
      if (kind === 'owner' || kind === 'subagent' || kind === 'share-viewer') return peerFor(kind)
      return undefined
    },
  })
}

async function bootSettingsHost(options = {}) {
  const host = await openRealHost({
    extraPatch: WEBSERVER_PATCH,
    ...(options.home === undefined ? {} : { home: options.home }),
    keepHome: options.keepHome === true,
  })
  installTestAuthProvider(host.ctx)
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  const scriptPath = await installFakeLarkCli(host.home, {
    botOpenId: BOT,
    chats: [
      { chatId: CHAT, name: 'First bot' },
      { chatId: SECOND_CHAT, name: 'Second bot' },
    ],
  })
  await host.ctx.plugin(pluginModule, pluginModule.Config(pluginConfig(scriptPath)))
  const origin = host.ctx.webServer.getOrigin()
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const response = await fetch(`${origin}${SETTINGS_PATH}`, { headers: OWNER })
    await response.body?.cancel()
    if (response.status !== 404) return { host, origin, scriptPath, pluginModule }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  await host.close()
  throw new Error('the Superagent settings route was not registered on the WebServer')
}

async function http(origin, options = {}) {
  const method = options.method ?? 'GET'
  const headers = { ...(options.headers ?? {}) }
  const init = { method, headers }
  if (options.body !== undefined) init.body = options.body
  let response
  try {
    response = await fetch(`${origin}${options.path ?? SETTINGS_PATH}`, init)
  } catch (error) {
    if (options.method === 'HEAD') throw error
    throw error
  }
  const text = await response.text()
  let value
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  return { response, status: response.status, headers: response.headers, text, value }
}

function jsonRequest(principal, body) {
  return {
    method: 'POST',
    headers: { ...(principal === undefined ? {} : { 'x-test-principal': principal }), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

function getAs(principal) {
  return { headers: principal === undefined ? {} : { 'x-test-principal': principal } }
}

async function readTextIfExists(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

/** Assert the read-only quiet-hours block exposes only the advanced Config fields. */
function assertAdvancedQuietHours(deployment, hiddenWindows, label) {
  const quietHours = deployment.notify.quietHours
  assert.deepEqual(
    Object.keys(quietHours).sort(),
    ['allow', 'perChat', 'timeZone'],
    `${label}: deployment.notify.quietHours carries only the advanced read-only fields`,
  )
  for (const removed of ['enabled', 'start', 'end', 'digestAt']) {
    assert.equal(removed in quietHours, false, `${label}: deployment.notify.quietHours.${removed} is not returned`)
  }
  const serialized = JSON.stringify(quietHours)
  for (const hidden of hiddenWindows) {
    assert.equal(serialized.includes(hidden), false, `${label}: window time ${hidden} never appears in the snapshot`)
  }
}

test('real Host settings route: owner authentication, validated writes, persistence and restart retention', async () => {
  const hosts = []
  let rootHome
  try {
    const first = await bootSettingsHost({ keepHome: true })
    hosts.push(first.host)
    const { host, origin, scriptPath, pluginModule } = first
    rootHome = host.home
    const expectedDeployment = JSON.parse(JSON.stringify(EXPECTED_DEPLOYMENT))
    expectedDeployment.notify.larkCli.command = scriptPath
    assert.equal(pluginModule.SUPERAGENT_SETTINGS_PATH, SETTINGS_PATH)

    const dataDir = join(host.home, 'data', 'dsh-superagent-workbench')
    const quietPath = join(dataDir, 'notification-quiet-hours.json')
    const bindingPath = join(dataDir, 'controller-feishu-binding.json')
    const controllerPath = join(dataDir, 'portfolio-controller.json')
    const patchPath = join(host.home, 'profiles', 'contract', 'cordis.patch.yml')
    const patchBefore = await readFile(patchPath, 'utf8')
    const agentsBefore = host.ctx.agents.list().map(agent => String(agent.id)).sort()

    // The existing read route is still registered and keeps its own contract.
    const existingRead = await host.ctx.webServer.readResource(
      new Request('http://webserver/superagent-workbench/api/read?sessionId=settings-probe&action=overview'),
      host.ctx.connection.browserPeer,
    )
    const existingReadBody = await existingRead.json()
    assert.equal(existingRead.status, 404, JSON.stringify(existingReadBody))
    assert.equal(existingReadBody.error.code, 'session-not-live')

    // No authentication header means anonymous: the required admission refuses it.
    for (const [method, path] of [['GET', SETTINGS_PATH], ['POST', SETTINGS_PATH]]) {
      const anonymous = await fetch(`${origin}${path}`, { method })
      await anonymous.body?.cancel()
      assert.ok(
        [401, 403, 503].includes(anonymous.status),
        `expected the required-admission route to reject an anonymous ${method}, got ${anonymous.status}`,
      )
    }
    const unknownCredential = await http(origin, { headers: { 'x-test-principal': 'unknown' } })
    assert.ok([401, 403, 503].includes(unknownCredential.status), unknownCredential.text)

    // Admitted non-owner and subagent principals are refused by the route.
    const viewerRead = await http(origin, getAs('share-viewer'))
    assert.equal(viewerRead.status, 403, viewerRead.text)
    assert.equal(viewerRead.value.error.code, 'owner-required')
    assert.match(viewerRead.value.error.message, /authenticated owner peer/)
    const subagentRead = await http(origin, getAs('subagent'))
    assert.equal(subagentRead.status, 403, subagentRead.text)
    assert.equal(subagentRead.value.error.code, 'subagent-refused')
    assert.match(subagentRead.value.error.message, /subagent source/)
    const viewerWrite = await http(origin, jsonRequest('share-viewer', {
      action: 'quiet-hours-set', enabled: true, start: '02:00', end: '08:00',
    }))
    assert.equal(viewerWrite.status, 403, viewerWrite.text)
    assert.equal(viewerWrite.value.error.code, 'owner-required')
    const subagentBind = await http(origin, jsonRequest('subagent', { action: 'controller-feishu-binding-bind', chatId: CHAT }))
    assert.equal(subagentBind.status, 403, subagentBind.text)
    assert.equal(subagentBind.value.error.code, 'subagent-refused')
    assert.equal(await readTextIfExists(quietPath), undefined, 'refused writes create no quiet-hours file')
    assert.equal(await readTextIfExists(bindingPath), undefined, 'refused writes create no binding file')

    // Owner GET without any sessionId: status, candidates and the deployment snapshot.
    const initial = await http(origin, getAs('owner'))
    assert.equal(initial.status, 200, initial.text)
    assert.equal(initial.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal(initial.headers.get('cache-control'), 'no-store')
    assert.equal(initial.text.includes('sessionId'), false)
    assert.equal(initial.value.quietHours.action, 'quiet-hours')
    assert.deepEqual(initial.value.quietHours.settings, { enabled: true, start: '22:00', end: '08:00' })
    assert.equal(initial.value.quietHours.stored, false)
    assert.equal(initial.value.feishuBinding.action, 'controller-feishu-binding-status')
    assert.equal(initial.value.feishuBinding.bound, false)
    assert.equal(initial.value.feishuBinding.state, 'unset')
    assert.equal(initial.value.feishuBinding.profile, PROFILE)
    assert.equal(initial.value.feishuBinding.botOpenId, BOT)
    assert.deepEqual(initial.value.feishuBinding.candidates, [
      { chatId: CHAT, name: 'First bot' },
      { chatId: SECOND_CHAT, name: 'Second bot' },
    ])
    assert.equal(initial.value.feishuBinding.controllerAvailable, false)
    assert.equal('controllerSessionId' in initial.value.feishuBinding, false)
    assert.match(initial.value.feishuBinding.message, /No current Portfolio Controller is recorded/)
    assert.deepEqual(initial.value.deployment, expectedDeployment)
    assertAdvancedQuietHours(initial.value.deployment, ['23:30', '06:15', '06:45', '22:00', '08:00'], 'initial GET')
    assert.equal(await pathExists(quietPath), false, 'GET never creates the quiet-hours file')
    assert.equal(await pathExists(bindingPath), false, 'GET never creates the binding file')

    // No current controller: status is readable, bind is refused and writes nothing.
    const refusedBind = await http(origin, jsonRequest('owner', { action: 'controller-feishu-binding-bind', chatId: CHAT }))
    assert.equal(refusedBind.status, 409, refusedBind.text)
    assert.equal(refusedBind.value.error.code, 'no-current-controller')
    assert.match(refusedBind.value.error.message, /no current Portfolio Controller is recorded/)
    assert.equal(await pathExists(bindingPath), false, 'the refused bind creates no binding file')

    // Record the current controller (the target of bind); the path does not need a live Session.
    await mkdir(dataDir, { recursive: true })
    await writeFile(controllerPath, JSON.stringify({
      version: 1,
      controller: { sessionId: CONTROLLER, name: 'portfolio-controller' },
    }), 'utf8')
    const withController = await http(origin, getAs('owner'))
    assert.equal(withController.status, 200, withController.text)
    assert.equal(withController.value.feishuBinding.controllerAvailable, true)
    assert.equal(withController.value.feishuBinding.controllerSessionId, CONTROLLER)

    // Rejected writes through the real HTTP route leave every file unchanged.
    const invalidQuiet = await http(origin, jsonRequest('owner', {
      action: 'quiet-hours-set', enabled: true, start: '09:00', end: '09:00',
    }))
    assert.equal(invalidQuiet.status, 400, invalidQuiet.text)
    assert.equal(invalidQuiet.value.error.code, 'notify-quiet-hours-invalid')
    assert.match(invalidQuiet.value.error.message, /both 09:00/)
    const unknownField = await http(origin, jsonRequest('owner', {
      action: 'quiet-hours-set', enabled: true, start: '02:00', end: '08:00', timeZone: 'UTC',
    }))
    assert.equal(unknownField.status, 400, unknownField.text)
    assert.equal(unknownField.value.error.code, 'unknown-field')
    assert.match(unknownField.value.error.message, /timeZone/)
    const unknownAction = await http(origin, jsonRequest('owner', { action: 'write-config' }))
    assert.equal(unknownAction.status, 400, unknownAction.text)
    assert.equal(unknownAction.value.error.code, 'unknown-action')
    const bindUnknownField = await http(origin, jsonRequest('owner', {
      action: 'controller-feishu-binding-bind', chatId: CHAT, sessionId: 'some-session',
    }))
    assert.equal(bindUnknownField.status, 400, bindUnknownField.text)
    assert.equal(bindUnknownField.value.error.code, 'unknown-field')
    assert.match(bindUnknownField.value.error.message, /sessionId/)
    const wrongMediaType = await http(origin, {
      method: 'POST',
      headers: { 'x-test-principal': 'owner', 'content-type': 'text/plain' },
      body: JSON.stringify({ action: 'quiet-hours-set', enabled: true, start: '02:00', end: '08:00' }),
    })
    assert.equal(wrongMediaType.status, 415, wrongMediaType.text)
    assert.equal(wrongMediaType.value.error.code, 'unsupported-media-type')
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      const wrongMethod = await http(origin, { method, headers: OWNER })
      assert.equal(wrongMethod.status, 405, `${method}: ${wrongMethod.text}`)
      assert.equal(wrongMethod.headers.get('allow'), 'GET, POST')
      assert.equal(wrongMethod.value.error.code, 'method-not-allowed')
      assert.match(wrongMethod.value.error.message, new RegExp(`Method ${method} is not allowed`))
    }
    assert.equal(await pathExists(quietPath), false, 'rejected quiet-hours writes create no file')
    assert.equal(await pathExists(bindingPath), false, 'rejected binding writes create no file')

    // Owner saves quiet hours: persisted in the existing global file.
    const savedQuiet = await http(origin, jsonRequest('owner', {
      action: 'quiet-hours-set', enabled: false, start: '2:05', end: '06:30',
    }))
    assert.equal(savedQuiet.status, 200, savedQuiet.text)
    assert.equal(savedQuiet.value.action, 'quiet-hours-set')
    assert.deepEqual(savedQuiet.value.settings, { enabled: false, start: '02:05', end: '06:30' })
    assert.equal(savedQuiet.value.digestAt, '06:30')
    assert.equal(savedQuiet.value.stored, true)
    assert.deepEqual(JSON.parse(await readFile(quietPath, 'utf8')), { enabled: false, start: '02:05', end: '06:30' })

    // Owner binds the current controller to one verified dedicated-bot p2p candidate.
    const bound = await http(origin, jsonRequest('owner', { action: 'controller-feishu-binding-bind', chatId: CHAT }))
    assert.equal(bound.status, 200, bound.text)
    assert.equal(bound.value.action, 'controller-feishu-binding-bind')
    assert.equal(bound.value.bound, true)
    assert.equal(bound.value.state, 'bound')
    assert.equal(bound.value.binding.chatId, CHAT)
    assert.equal(bound.value.binding.profile, PROFILE)
    assert.equal(bound.value.binding.botOpenId, BOT)
    assert.equal(bound.value.binding.source, 'manual')
    assert.deepEqual(bound.value.candidates, [
      { chatId: CHAT, name: 'First bot' },
      { chatId: SECOND_CHAT, name: 'Second bot' },
    ])
    const bindingFile = await readTextIfExists(bindingPath)
    const persistedBound = JSON.parse(bindingFile)
    assert.equal(persistedBound.version, 1)
    assert.equal(persistedBound.role, 'controller')
    assert.equal(persistedBound.status, 'bound')
    assert.equal(persistedBound.binding.kind, 'p2p')
    assert.equal(persistedBound.binding.conversation.chatId, CHAT)
    assert.equal(persistedBound.binding.profile, PROFILE)
    assert.equal(persistedBound.binding.botOpenId, BOT)
    assert.equal(persistedBound.binding.source, 'manual')

    // A later failed write leaves the successful state byte-for-byte intact.
    const quietBytes = await readFile(quietPath, 'utf8')
    const failedQuiet = await http(origin, jsonRequest('owner', {
      action: 'quiet-hours-set', enabled: true, start: '25:00', end: '08:00',
    }))
    assert.equal(failedQuiet.status, 400, failedQuiet.text)
    assert.equal(failedQuiet.value.error.code, 'notify-quiet-hours-invalid')
    const failedBind = await http(origin, jsonRequest('owner', {
      action: 'controller-feishu-binding-bind', chatId: 'oc_not_an_owner_p2p',
    }))
    assert.equal(failedBind.status, 400, failedBind.text)
    assert.equal(failedBind.value.error.code, 'candidate-not-found')
    const failedUnbind = await http(origin, jsonRequest('owner', {
      action: 'controller-feishu-binding-unbind', chatId: CHAT,
    }))
    assert.equal(failedUnbind.status, 400, failedUnbind.text)
    assert.equal(failedUnbind.value.error.code, 'unknown-field')
    assert.equal(await readFile(quietPath, 'utf8'), quietBytes, 'a failed save leaves the saved quiet hours intact')
    assert.equal(await readTextIfExists(bindingPath), bindingFile, 'a failed bind/unbind leaves the saved binding intact')

    const afterWrites = await http(origin, getAs('owner'))
    assert.equal(afterWrites.status, 200, afterWrites.text)
    assert.equal(afterWrites.value.quietHours.stored, true)
    assert.deepEqual(afterWrites.value.quietHours.settings, { enabled: false, start: '02:05', end: '06:30' })
    assert.equal(afterWrites.value.quietHours.digestAt, '06:30')
    assert.equal(afterWrites.value.feishuBinding.bound, true)
    assert.equal(afterWrites.value.feishuBinding.binding.chatId, CHAT)
    assert.equal(afterWrites.value.feishuBinding.controllerAvailable, true)
    assert.equal(afterWrites.value.feishuBinding.controllerSessionId, CONTROLLER)
    assert.deepEqual(afterWrites.value.deployment, expectedDeployment, 'the read-only snapshot is unchanged by writes')
    assertAdvancedQuietHours(afterWrites.value.deployment, ['23:30', '06:15', '06:45', '02:05', '06:30'], 'GET after saving 02:05–06:30')
    assert.equal(await readFile(patchPath, 'utf8'), patchBefore, 'the route never writes cordis.patch.yml')
    assert.deepEqual(
      host.ctx.agents.list().map(agent => String(agent.id)).sort(),
      agentsBefore,
      'settings reads and writes create or select no Session',
    )

    // Restart 1: a fresh Host on the same home reads the persisted values.
    await host.close()
    const second = await bootSettingsHost({ home: rootHome, keepHome: true })
    hosts.push(second.host)
    const restarted = await http(second.origin, getAs('owner'))
    assert.equal(restarted.status, 200, restarted.text)
    assert.equal(restarted.value.quietHours.stored, true)
    assert.deepEqual(restarted.value.quietHours.settings, { enabled: false, start: '02:05', end: '06:30' })
    assert.equal(restarted.value.quietHours.digestAt, '06:30')
    assert.equal(restarted.value.feishuBinding.bound, true)
    assert.equal(restarted.value.feishuBinding.state, 'bound')
    assert.equal(restarted.value.feishuBinding.binding.chatId, CHAT)
    assert.equal(restarted.value.feishuBinding.binding.profile, PROFILE)
    assert.equal(restarted.value.feishuBinding.binding.botOpenId, BOT)
    assert.equal(restarted.value.feishuBinding.controllerAvailable, true)
    assert.equal(restarted.value.feishuBinding.controllerSessionId, CONTROLLER)
    const restartedDeployment = JSON.parse(JSON.stringify(EXPECTED_DEPLOYMENT))
    restartedDeployment.notify.larkCli.command = second.scriptPath
    assert.deepEqual(restarted.value.deployment, restartedDeployment)
    assertAdvancedQuietHours(restarted.value.deployment, ['23:30', '06:15', '06:45', '02:05', '06:30'], 'GET after restart')

    // Owner unbinds: the explicit marker is persisted.
    const unbound = await http(second.origin, jsonRequest('owner', { action: 'controller-feishu-binding-unbind' }))
    assert.equal(unbound.status, 200, unbound.text)
    assert.equal(unbound.value.action, 'controller-feishu-binding-unbind')
    assert.equal(unbound.value.bound, false)
    assert.equal(unbound.value.state, 'unbound')
    assert.equal(typeof unbound.value.unboundAt, 'string')
    const unboundFile = JSON.parse(await readFile(bindingPath, 'utf8'))
    assert.equal(unboundFile.status, 'unbound')
    assert.equal('binding' in unboundFile, false)
    const afterUnbind = await http(second.origin, getAs('owner'))
    assert.equal(afterUnbind.status, 200, afterUnbind.text)
    assert.equal(afterUnbind.value.feishuBinding.bound, false)
    assert.equal(afterUnbind.value.feishuBinding.state, 'unbound')
    assert.match(afterUnbind.value.feishuBinding.unboundReason, /explicitly unbound/)
    await second.host.close()

    // Restart 2: quiet hours survive and the explicit unbind is not re-seeded.
    const third = await bootSettingsHost({ home: rootHome })
    hosts.push(third.host)
    const finalRead = await http(third.origin, getAs('owner'))
    assert.equal(finalRead.status, 200, finalRead.text)
    assert.deepEqual(finalRead.value.quietHours.settings, { enabled: false, start: '02:05', end: '06:30' })
    assert.equal(finalRead.value.quietHours.stored, true)
    assert.equal(finalRead.value.feishuBinding.bound, false)
    assert.equal(finalRead.value.feishuBinding.state, 'unbound')
    assert.equal(finalRead.value.feishuBinding.controllerAvailable, true)
    assert.equal(finalRead.value.feishuBinding.controllerSessionId, CONTROLLER)
    assert.deepEqual(finalRead.value.feishuBinding.candidates, [
      { chatId: CHAT, name: 'First bot' },
      { chatId: SECOND_CHAT, name: 'Second bot' },
    ])
    await third.host.close()
  } finally {
    for (const host of hosts.reverse()) {
      try {
        await host.close()
      } catch {
        // Best-effort cleanup; the final Host may already be closed.
      }
    }
    if (rootHome !== undefined) await rm(rootHome, { recursive: true, force: true })
  }
})

test('a base-only Host without WebServer still loads the plugin and keeps the session command', async () => {
  const baseHost = await openRealHost()
  const handles = []
  try {
    const ctx = baseHost.ctx
    assert.equal(ctx.get('webServer'), undefined, 'the base-only Host has no WebServer')
    const pluginModule = await import(pathToFileURL(join(baseHost.workspace, 'lib', 'index.js')).href)
    assert.equal(pluginModule.SUPERAGENT_SETTINGS_PATH, SETTINGS_PATH)
    await ctx.plugin(pluginModule, pluginModule.Config({ rtk: { enabled: false } }))
    assert.equal(ctx.get('webServer'), undefined)
    const handle = await ctx.agents.create({
      sessionId: 'settings-base-only-agent',
      meta: { cwd: baseHost.home },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    handles.push(handle)
    assert.notEqual(
      ctx.commands.find(handle.agent, 'superagent-workspace'),
      undefined,
      'the superagent-workspace command remains available without the optional settings route',
    )
  } finally {
    for (const handle of handles.reverse()) await handle.dispose()
    await baseHost.close()
  }
})
