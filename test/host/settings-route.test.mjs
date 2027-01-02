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
  const logPath = join(dir, 'invocations.jsonl')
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
    "import { appendFileSync, readFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    `const logPath = ${JSON.stringify(logPath)}`,
    "let stdin = ''",
    "if (args.includes('--content')) stdin = readFileSync(0, 'utf8')",
    'appendFileSync(logPath, JSON.stringify({ args, stdin }) + "\\n")',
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
  return { scriptPath, logPath }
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
  try {
    installTestAuthProvider(host.ctx)
    const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
    const { scriptPath, logPath } = await installFakeLarkCli(host.home, {
      botOpenId: BOT,
      chats: [
        { chatId: CHAT, name: 'First bot' },
        { chatId: SECOND_CHAT, name: 'Second bot' },
      ],
    })
    const config = pluginConfig(scriptPath)
    if (options.configureConfig !== undefined) options.configureConfig(config)
    if (options.beforePlugin !== undefined) await options.beforePlugin(host)
    await host.ctx.plugin(pluginModule, pluginModule.Config(config))
    const origin = host.ctx.webServer.getOrigin()
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const response = await fetch(`${origin}${SETTINGS_PATH}`, { headers: OWNER })
      await response.body?.cancel()
      if (response.status !== 404) return { host, origin, scriptPath, logPath, pluginModule }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error('the Superagent settings route was not registered on the WebServer')
  } catch (error) {
    try {
      await host.close()
    } catch {
      // Best-effort cleanup when boot failed midway.
    }
    throw error
  }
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

async function readLarkInvocationLog(logPath) {
  let text
  try {
    text = await readFile(logPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line))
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

test('real Host settings route: saving quiet hours recalculates the running policy immediately and reports the summary', async () => {
  const FEATURE = 'demo'
  const DELIVERY_TITLE = '登录改造已完成'
  const DELIVERY_SUMMARY = '新的登录流程已经上线，旧入口仍然可用。'
  const now = Date.now()
  const localMinuteOfDay = new Date(now).getUTCHours() * 60 + new Date(now).getUTCMinutes()
  const clock = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
  const start = clock((localMinuteOfDay - 120 + 1440) % 1440)
  const shorterEnd = clock((localMinuteOfDay + 60) % 1440)
  let host
  try {
    const booted = await bootSettingsHost({
      configureConfig(config) {
        // Quiet hours currently hold "now" in UTC, with no kind allowed through.
        config.notify.quietHours = {
          enabled: true,
          start,
          end: shorterEnd,
          digestAt: shorterEnd,
          allow: [],
          timeZone: 'UTC',
          perChat: {},
        }
        // The real lark-cli transport may send to the subscribed owner chat.
        config.notify.larkCli.chatAllowlist = [CHAT]
        config.notify.bucket = { capacity: 30, refillMs: 3_600_000 }
      },
      async beforePlugin(h) {
        const dataDir = join(h.home, 'data', 'dsh-superagent-workbench')
        await mkdir(dataDir, { recursive: true })
        const workspace = join(h.home, 'workspace')
        const at = '2026-12-22T00:00:00.000Z'
        // A real subscribed chat/feature so policy.submit targets the owner p2p.
        await writeFile(join(dataDir, 'notifications.json'), JSON.stringify({
          version: 1,
          subscriptions: [{ chatId: CHAT, workspace, feature: FEATURE, by: 'human', at }],
          workspaceSwitches: [{ workspace, enabled: true, chatId: CHAT }],
          featureSwitches: [],
          lastSent: {},
          bucket: {},
          pending: [],
        }), 'utf8')
      },
    })
    const { origin, logPath, pluginModule } = booted
    host = booted.host
    const workspace = join(host.home, 'workspace')
    const dataDir = join(host.home, 'data', 'dsh-superagent-workbench')
    const statePath = join(dataDir, 'notifications.json')
    const quietPath = join(dataDir, 'notification-quiet-hours.json')
    const policy = host.ctx.get(pluginModule.NOTIFY_POLICY_SERVICE_NAME)
    assert.ok(policy, 'the real Host provides the running superagentNotifyPolicy service')

    const decision = {
      kind: 'run.needs-human',
      workspace,
      feature: FEATURE,
      stateVersion: 'needs-human:hd-host-settings-recalc@needs-decision#1',
      itemKey: 'decision:hd-host-settings-recalc',
      tickets: [],
      humanDecision: {
        id: 'hd-host-settings-recalc',
        version: 1,
        source: 'needs-decision',
        sourceKind: 'needs-decision',
        task: `${FEATURE}/03-decide`,
        title: 'Host settings recalc decision',
        decide: 'Should the held decision leave as soon as quiet hours allow it?',
        whyNow: 'The saved quiet-hours window was changed in Settings.',
        recommendation: 'Send the independent card immediately.',
        howToReply: 'Reply 1 to agree / 2 to decline / 3 to hold.',
      },
    }
    const delivery = (version, title, summary) => ({
      kind: 'run.completed',
      workspace,
      feature: FEATURE,
      stateVersion: version,
      tickets: [],
      review: { verdict: 'pass', cycle: 2 },
      delivery: { title, summary },
    })
    const firstDelivery = delivery('completed:review-2', DELIVERY_TITLE, DELIVERY_SUMMARY)
    const secondDelivery = delivery('completed:review-3', '导出中心支持断点续传', '大文件导出中断后可以从上次的位置继续。')
    for (const event of [decision, firstDelivery, secondDelivery]) {
      assert.equal((await policy.submit(event)).outcome, 'buffered', `${event.stateVersion} waits inside quiet hours`)
    }
    let state = JSON.parse(await readFile(statePath, 'utf8'))
    assert.equal(state.pending.length, 3, 'the decision and both deliveries wait in pending')
    assert.ok(state.pending.every(entry => entry.reason === 'quiet-hours'))
    assert.equal((await readLarkInvocationLog(logPath)).filter(invocation => invocation.args.includes('--content')).length, 0,
      'nothing is delivered while the window holds them')

    // First Settings save: a narrower window that still contains "now". The
    // running policy recalculates every held entry to the new end at once.
    const moved = await http(origin, jsonRequest('owner', {
      action: 'quiet-hours-set', enabled: true, start, end: shorterEnd,
    }))
    assert.equal(moved.status, 200, moved.text)
    assert.equal(moved.value.action, 'quiet-hours-set')
    assert.equal(moved.value.stored, true)
    assert.equal(moved.value.digestAt, shorterEnd)
    assert.deepEqual(moved.value.settings, { enabled: true, start, end: shorterEnd })
    assert.deepEqual(moved.value.recalculated, { sent: 0, digests: 0, pending: 3 },
      'the save result reports the recalculation summary of the running policy')
    assert.match(moved.value.message, /recalculated immediately/)
    state = JSON.parse(await readFile(statePath, 'utf8'))
    assert.equal(state.pending.length, 3, 'still inside the new window, nothing leaves yet')
    const quiet = await import(pathToFileURL(join(host.workspace, 'lib', 'notification-quiet-hours.js')).href)
    const expectedEnd = new Date(quiet.nextDailyOccurrenceMs(now, shorterEnd, 'UTC')).toISOString()
    assert.ok(state.pending.every(entry => entry.dueAt === expectedEnd),
      'the running policy moved every held entry to the new end at once')
    assert.equal((await readLarkInvocationLog(logPath)).filter(invocation => invocation.args.includes('--content')).length, 0,
      'the moved entries are still held, not sent early')

    // Second Settings save: turn quiet hours off. The running policy releases
    // immediately: the decision as its own message and both deliveries as one
    // merged plain-text summary, before any scheduler tick.
    const released = await http(origin, jsonRequest('owner', {
      action: 'quiet-hours-set', enabled: false, start: '22:00', end: '08:00',
    }))
    assert.equal(released.status, 200, released.text)
    assert.equal(released.value.stored, true)
    assert.deepEqual(released.value.settings, { enabled: false, start: '22:00', end: '08:00' })
    assert.deepEqual(released.value.recalculated, { sent: 2, digests: 0, pending: 0 },
      'turning quiet hours off releases the held messages at once, as the old command did')
    assert.equal('error' in released.value.recalculated, false)
    assert.deepEqual(JSON.parse(await readFile(quietPath, 'utf8')), { enabled: false, start: '22:00', end: '08:00' })
    const sends = (await readLarkInvocationLog(logPath))
      .filter(invocation => invocation.args.includes('--content') && invocation.args.includes('--msg-type'))
    assert.equal(sends.length, 2, 'exactly two messages reached lark-cli immediately after the Settings save')
    const decisionCall = sends.find(invocation => JSON.parse(invocation.stdin)?.zh_cn?.title === 'Host settings recalc decision')
    assert.ok(decisionCall, 'the held written decision leaves as its own message with its written title')
    const decisionBody = JSON.parse(decisionCall.stdin).zh_cn.content[0][0].text
    assert.deepEqual(decisionBody.trimEnd().split('\n'), [
      '**What you need to decide:** Should the held decision leave as soon as quiet hours allow it?',
      '**Why this needs you now:** The saved quiet-hours window was changed in Settings.',
      '**My recommendation:** Send the independent card immediately.',
      '**How you can reply:** Reply 1 to agree / 2 to decline / 3 to hold.',
    ], 'the released decision is the same four-line written-decision message as before')
    for (const forbidden of [DELIVERY_TITLE, '导出中心支持断点续传', 'Delivered: ']) {
      assert.equal(JSON.stringify(decisionCall.stdin).includes(forbidden), false,
        `the released decision carries no delivery content: ${forbidden}`)
    }
    const summarySends = sends.filter(invocation => invocation !== decisionCall)
    assert.equal(summarySends.length, 1, 'both held deliveries leave as one merged plain-text summary')
    const summaryPayload = JSON.parse(summarySends[0].stdin)
    assert.equal(summaryPayload.schema, undefined, 'the delivery summary is plain text, never a card')
    assert.equal(summaryPayload.zh_cn.title, '')
    assert.equal(summaryPayload.zh_cn.content[0][0].text, [
      `Delivered: ${DELIVERY_TITLE}`,
      DELIVERY_SUMMARY,
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续。',
    ].join('\n'))
    state = JSON.parse(await readFile(statePath, 'utf8'))
    assert.deepEqual(state.pending, [], 'the real Host pending buffer is empty after the immediate release')
    assert.equal(Object.keys(state.lastSent).length, 2,
      'one dedupe slot for the merged deliveries and one for the independent decision')
    assert.deepEqual(Object.values(state.lastSent).sort(), [
      'completed:review-3',
      'needs-human:hd-host-settings-recalc@needs-decision#1',
    ], 'every released state version is recorded as sent in the real Host state')
    assert.equal(state.bucket[CHAT].tokens, 29, 'the merged summary spends one token; the decision spends none')

    // Saving the same setting again recalculates once more and touches nothing
    // already sent: a repeated save never duplicates or reorders messages.
    const again = await http(origin, jsonRequest('owner', {
      action: 'quiet-hours-set', enabled: false, start: '22:00', end: '08:00',
    }))
    assert.equal(again.status, 200, again.text)
    assert.deepEqual(again.value.recalculated, { sent: 0, digests: 0, pending: 0 })
    const sendsAfterRepeat = (await readLarkInvocationLog(logPath))
      .filter(invocation => invocation.args.includes('--content') && invocation.args.includes('--msg-type'))
    assert.equal(sendsAfterRepeat.length, 2, 'a repeated save never resends already-sent messages')
    const stateAfterRepeat = JSON.parse(await readFile(statePath, 'utf8'))
    assert.deepEqual(stateAfterRepeat.pending, [])
    assert.equal(stateAfterRepeat.bucket[CHAT].tokens, 29)
    assert.deepEqual(stateAfterRepeat.lastSent, state.lastSent)
  } finally {
    await host?.close()
  }
})
