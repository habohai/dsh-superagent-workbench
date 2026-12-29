/**
 * Real Host acceptance for progress-notify/02 plus needs-human-notifications/05:
 * the plugin provides the Host notification sender, and its default transport
 * is the official `lark-cli` over DSH's `ctx.subprocess` (fail closed on the
 * configured chat allowlist). With the allowlist empty the send degrades
 * quietly (warning, no throw, no delivery, no run/ticket change); with a fake
 * lark-cli subprocess the exact message the template rendered is delivered
 * once and deduplicated by ticket 01's state version.
 *
 * The Host test also keeps the old Feishu-gateway `feishu_send_to_chat` path
 * as an explicit opt-in (`notify.larkCli.transport: 'tool'`): one test builds
 * that transport directly and exercises the real `ctx.tools.execute` pipeline,
 * while the default-path tests assert the gateway is never called.
 */

import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callPanel, callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import { ticketBody, waitFor } from './helpers/workspace-run-script.mjs'

const CHAT = 'oc_progress_notify'
const THREAD = 'omt_progress_notify'
const WEBSERVER_PATCH = `- insert:
    - id: webserver
      name: '@deepseek-ai/dsh-host-webserver'
      config:
        host: 127.0.0.1
        port: 0
`
const FEATURE = 'demo'
const SESSION = 'progress-notify-main'
const NOW = '2026-12-21T12:00:00.000Z'

let host
let modules

before(async () => {
  host = await openRealHost({ bundle: true, extraPatch: WEBSERVER_PATCH })
  const load = name => import(pathToFileURL(join(host.workspace, 'lib', name)).href)
  modules = {
    directory: await load('conversation-directory.js'),
    events: await load('notification-events.js'),
    observer: await load('notification-observer.js'),
    operations: await load('notify-operations.js'),
    policy: await load('notification-policy.js'),
    render: await load('notification-render.js'),
    send: await load('notification-send.js'),
    store: await load('notification-store.js'),
    transport: await load('notification-transport.js'),
    lark: await load('notification-lark.js'),
  }
})

after(async () => {
  await host?.close()
})

function hostFlagValue(argv, flag) {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

/**
 * Fake ctx.subprocess for the default lark-cli transport in the Host tests.
 *
 * It answers the thread lookup with a latest message id and records every
 * message send/reply (argv + stdin) the transport makes. `messages` is the
 * one-entry-per-delivered-message view the old host tests used to call `calls`.
 */
class FakeLarkCliProcess {
  constructor() {
    this.spawns = []
    this.messages = []
    this.sendFailure = undefined
    this.threadCounter = 0
  }

  spawn(spec) {
    this.spawns.push(spec)
    const argv = spec.argv
    const shortcut = argv.find(argument => argument.startsWith('+'))
    let stdout = ''
    let stderr = ''
    let exitCode = 0
    if (shortcut === '+threads-messages-list') {
      this.threadCounter += 1
      stdout = JSON.stringify({ items: [{ message_id: `om_host_latest_${this.threadCounter}` }] })
    } else if (shortcut === '+messages-send' || shortcut === '+messages-reply') {
      const stdin = spec.stdio.stdin
      const text = typeof stdin === 'object' ? stdin.data : ''
      const message = {
        argv: [...argv],
        shortcut,
        text,
        chatId: hostFlagValue(argv, '--chat-id'),
        threadId: hostFlagValue(argv, '--thread'),
        messageId: hostFlagValue(argv, '--message-id'),
        idempotencyKey: hostFlagValue(argv, '--idempotency-key'),
        replyInThread: argv.includes('--reply-in-thread'),
        as: hostFlagValue(argv, '--as'),
        profile: hostFlagValue(argv, '--profile'),
      }
      if (hostFlagValue(argv, '--msg-type') === 'post') {
        const payload = JSON.parse(text)
        const md = payload.zh_cn.content[0][0]
        message.title = payload.zh_cn.title
        message.markdown = md.text
        message.mdTag = md.tag
      }
      this.messages.push(message)
      if (this.sendFailure !== undefined) {
        exitCode = this.sendFailure.exitCode ?? 1
        stderr = this.sendFailure.stderr ?? ''
      }
    }
    const stdoutReader = { readFrom: () => ({ text: stdout }) }
    const stderrReader = { readFrom: () => ({ text: stderr }) }
    return {
      collected: { stdout: stdoutReader, stderr: stderrReader },
      done: Promise.resolve({ exitCode, signal: null }),
      terminate: () => undefined,
    }
  }
}

async function createRuntime(workspace, options = {}) {
  const root = await mkdtemp(join(host.home, 'progress-notify-'))
  const file = join(root, 'notifications.json')
  const directory = modules.directory.createMemoryConversationDirectory([
    { conversation: { chatId: CHAT, threadId: THREAD }, sessionId: SESSION },
  ])
  const store = new modules.store.NotificationStore(file)
  const clock = { now: options.now ?? Date.parse(NOW) }
  const operations = modules.operations.createNotifyOperations({
    store,
    directory,
    language: 'en',
    now: () => clock.now,
  })
  const warnings = []
  const fakeLark = new FakeLarkCliProcess()
  const transport = modules.lark.createLarkCliNotifyTransport({
    subprocess: fakeLark,
    command: 'lark-cli',
    profile: options.profile ?? '',
    chatAllowlist: options.chatAllowlist ?? [CHAT],
    timeoutMs: 2_000,
  })
  const sender = modules.send.createNotificationSender({
    store,
    operations,
    transport,
    language: 'en',
    warn: message => warnings.push(message),
  })
  const policy = modules.policy.createNotificationPolicy({
    store,
    operations,
    sender,
    ...(options.config === undefined ? {} : { config: options.config }),
    now: () => clock.now,
    warn: message => warnings.push(message),
  })
  return {
    root,
    file,
    directory,
    store,
    operations,
    transport,
    sender,
    policy,
    warnings,
    clock,
    fakeLark,
    spawns: fakeLark.spawns,
    calls: fakeLark.messages,
  }
}

async function createFeatureWorkspace(label) {
  const workspace = join(await mkdtemp(join(host.home, `${label}-`)), 'workspace')
  const issues = join(workspace, '.scratch', FEATURE, 'issues')
  await mkdir(issues, { recursive: true })
  const ticketPath = join(issues, '01-first.md')
  const ticket = [
    '# 01: first ticket',
    '',
    '**Status:** ready-for-agent',
    '**Execution:** blocked',
    '',
  ].join('\n')
  await writeFile(ticketPath, ticket, 'utf8')
  return { workspace, ticketPath, ticket }
}

async function subscribe(runtime, workspace, feature = FEATURE) {
  await runtime.store.run((state) => {
    modules.store.setWorkspaceSwitch(state, { workspace, enabled: true })
    modules.store.subscribe(state, {
      chatId: CHAT,
      threadId: THREAD,
      workspace,
      feature,
      by: 'human',
      at: NOW,
    })
  })
}

function completedEvent(workspace, version, tickets = ['01-first']) {
  return {
    kind: 'run.completed',
    workspace,
    feature: FEATURE,
    stateVersion: version,
    tickets: tickets.map(id => ({
      id,
      title: `${id} title`,
      execution: 'done',
      file: `.scratch/${FEATURE}/issues/${id}.md`,
    })),
    review: { verdict: 'pass', cycle: tickets.length === 1 ? 1 : 2 },
  }
}

async function addTicket(workspace, id) {
  const path = join(workspace, '.scratch', FEATURE, 'issues', `${id}.md`)
  await writeFile(path, [
    `# ${id}: ${id} ticket`,
    '',
    '**Status:** ready-for-agent',
    '**Execution:** done',
    '',
  ].join('\n'), 'utf8')
  return path
}

function needsHumanEvent(workspace, version) {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: version,
    tickets: [{
      id: '01-first',
      title: 'First ticket',
      execution: 'blocked',
      file: `.scratch/${FEATURE}/issues/01-first.md`,
    }],
  }
}

async function fakeGateway(calls) {
  const { defineTool } = await import('@deepseek-ai/dsh-tools')
  return host.ctx.tools.register(defineTool({
    name: modules.transport.FEISHU_SEND_TOOL_NAME,
    description: 'Fake Feishu gateway used by the progress-notify host test.',
    parameters: {
      chat: { type: 'string', required: true },
      text: { type: 'string', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          chat: { type: 'string' },
          messageId: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `sent to ${String(value.chat)}` }],
    },
    async execute(args) {
      calls.push(args)
      return { ok: true, chat: args.chat, messageId: 'om_fake_message' }
    },
  }))
}

test('the plugin provides one Host notification sender under superagentNotify', () => {
  const provided = host.ctx.get(modules.send.NOTIFY_SENDER_SERVICE_NAME)
  assert.ok(provided, 'the plugin provides the notification sender service')
  assert.equal(typeof provided.publish, 'function')
  assert.equal(typeof provided.send, 'function')
})

test('an empty lark-cli allowlist fails closed without spawning the CLI and changes no run or ticket state', async () => {
  assert.equal(
    host.ctx.tools.get(modules.transport.FEISHU_SEND_TOOL_NAME),
    undefined,
    'the real Feishu gateway tool is not installed in this host',
  )
  const { workspace, ticketPath, ticket } = await createFeatureWorkspace('missing-lark-allowlist')
  const runtime = await createRuntime(workspace, { chatAllowlist: [] })
  try {
    await subscribe(runtime, workspace)
    const result = await runtime.sender.publish(needsHumanEvent(workspace, 'needs-human:01-first@blocked#2'))
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].outcome, 'failed')
    assert.equal(result.results[0].code, 'chat-not-allowed', 'the failure carries the fail-closed transport code')
    assert.equal(runtime.spawns.length, 0, 'an empty allowlist never spawns lark-cli')
    assert.equal(runtime.calls.length, 0)
    assert.equal(runtime.warnings.length, 1)
    assert.match(runtime.warnings[0], /chat-not-allowed/u)
    assert.match(runtime.warnings[0], /chatAllowlist is empty/u)

    const state = await runtime.store.read()
    assert.deepEqual(state.lastSent, {}, 'a failed send records no dedupe version')
    assert.equal(await readFile(ticketPath, 'utf8'), ticket, 'the ticket file is untouched')
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('a fake lark-cli delivers the rendered template once and dedupes it without feishu_send_to_chat', async () => {
  const gatewayCalls = []
  const disposeGateway = await fakeGateway(gatewayCalls)
  const { workspace } = await createFeatureWorkspace('fake-lark-cli')
  const runtime = await createRuntime(workspace)
  const calls = runtime.calls
  try {
    await subscribe(runtime, workspace)
    const event = needsHumanEvent(workspace, 'needs-human:01-first@blocked#2')

    const first = await runtime.sender.publish(event)
    assert.deepEqual(
      first.results.map(entry => [entry.chatId, entry.outcome]),
      [[CHAT, 'sent']],
      'the subscribed chat receives the event',
    )
    assert.equal(gatewayCalls.length, 0, 'the default path never calls feishu_send_to_chat')
    assert.equal(calls.length, 1, 'lark-cli received exactly one message')
    assert.equal(runtime.spawns.length, 2, 'the thread lookup then the thread reply')
    assert.equal(runtime.spawns[0].argv.includes('+threads-messages-list'), true)
    assert.equal(hostFlagValue(runtime.spawns[0].argv, '--thread'), THREAD)
    assert.equal(runtime.spawns[0].argv.includes('--as'), true)
    assert.equal(hostFlagValue(runtime.spawns[0].argv, '--as'), 'bot')
    assert.equal(calls[0].shortcut, '+messages-reply')
    assert.equal(calls[0].messageId, 'om_host_latest_1', 'the reply targets the thread latest message')
    assert.equal(calls[0].replyInThread, true)
    assert.equal(calls[0].as, 'bot')
    assert.equal(calls[0].profile, undefined, 'an empty profile adds no flag')
    assert.equal(hostFlagValue(calls[0].argv, '--msg-type'), 'post')
    assert.equal(hostFlagValue(calls[0].argv, '--content'), '-')
    assert.equal(calls[0].argv.includes('--markdown'), false)
    assert.ok(calls[0].idempotencyKey !== undefined && calls[0].idempotencyKey.length <= 50)
    assert.equal(calls[0].title, '[Superagent needs a human] demo', 'the needs-human heading is the real post title')
    assert.equal(calls[0].mdTag, 'md')
    assert.doesNotMatch(calls[0].markdown, /^## /mu, 'the heading is not repeated in the body')
    assert.match(calls[0].markdown, /^- `01-first` · First ticket — blocked: waiting for a human$/mu, 'one concise ticket line')
    assert.match(calls[0].markdown, /^\*\*Next step:\*\* /mu)
    assert.match(calls[0].markdown, /^\*\*Reply options\*\*: reply `1` to act on the suggestion \/ `2` to decline \/ `3` to hold$/mu)
    assert.match(calls[0].markdown, /^1\. \*\*Act on the suggestion\*\*/mu)
    assert.match(calls[0].markdown, /^2\. \*\*Decline\*\*/mu)
    assert.match(calls[0].markdown, /^3\. \*\*Hold\*\*/mu)
    assert.match(calls[0].markdown, /`superagent_task`/u, 'the options use inline code and a concrete tool name')
    assert.match(calls[0].markdown, /01-first/u)
    assert.equal((calls[0].markdown.match(/First ticket/gu) ?? []).length, 1, 'the ticket title appears once')
    assert.doesNotMatch(calls[0].markdown, /^Entry: |\.scratch\/|\/Users\//mu, 'no local entry path')

    const state = await runtime.store.read()
    assert.equal(Object.keys(state.lastSent).length, 1, 'the sent state version is recorded')

    const second = await runtime.sender.publish(event)
    assert.equal(second.results[0].outcome, 'suppressed')
    assert.equal(calls.length, 1, 'the same state version is not sent twice')

    // A new state version is a new event and is delivered.
    const third = await runtime.sender.publish(needsHumanEvent(workspace, 'needs-human:01-first@blocked#3'))
    assert.equal(third.results[0].outcome, 'sent')
    assert.equal(calls.length, 2)
    assert.notEqual(calls[1].idempotencyKey, calls[0].idempotencyKey, 'a new version gets a new idempotency key')

    // Once unsubscribed, nothing is sent.
    await runtime.store.run(state => modules.store.unsubscribe(state, {
      chatId: CHAT,
      threadId: THREAD,
      workspace,
      feature: FEATURE,
    }))
    const fourth = await runtime.sender.publish(needsHumanEvent(workspace, 'needs-human:01-first@blocked#4'))
    assert.deepEqual(fourth.results, [])
    assert.equal(calls.length, 2)
  } finally {
    disposeGateway()
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('a lark-cli failure warns once, leaves the version retryable and retries with the same idempotency key', async () => {
  const { workspace } = await createFeatureWorkspace('lark-cli-failure')
  const runtime = await createRuntime(workspace)
  try {
    await subscribe(runtime, workspace)
    const event = needsHumanEvent(workspace, 'needs-human:01-first@blocked#8')
    runtime.fakeLark.sendFailure = { exitCode: 1, stderr: 'Error: not logged in. Run lark-cli auth login.' }
    const failed = await runtime.sender.publish(event)
    assert.equal(failed.results[0].outcome, 'failed')
    assert.equal(failed.results[0].code, 'not-authenticated')
    assert.equal(runtime.warnings.length, 1, 'one warning for the failed attempt')
    assert.match(runtime.warnings[0], /not-authenticated/u)
    assert.deepEqual((await runtime.store.read()).lastSent, {}, 'the failed version stays unsent')
    assert.equal(runtime.calls.length, 1)

    runtime.fakeLark.sendFailure = undefined
    const retried = await runtime.sender.publish(event)
    assert.equal(retried.results[0].outcome, 'sent')
    assert.equal(runtime.calls.length, 2)
    assert.equal(runtime.calls[0].idempotencyKey, runtime.calls[1].idempotencyKey,
      'the retry of the same state version reuses the stable idempotency key')
    assert.ok(runtime.calls[1].idempotencyKey.length <= 50)
    assert.equal(Object.keys((await runtime.store.read()).lastSent).length, 1)
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('the default Host lark-cli path needs no habo-assistant binding and really runs through ctx.subprocess', async () => {
  const home = await mkdtemp(join(host.home, 'lark-cli-e2e-home-'))
  const workspace = join(home, 'workspace')
  await mkdir(workspace, { recursive: true })
  const dataDir = join(home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  const notificationFile = join(dataDir, 'notifications.json')
  const at = '2026-12-22T00:00:00.000Z'
  await writeFile(notificationFile, JSON.stringify({
    version: 1,
    subscriptions: [],
    workspaceSwitches: [{ workspace, enabled: true, chatId: CHAT }],
    featureSwitches: [],
    lastSent: {},
    bucket: {},
    pending: [],
  }), 'utf8')

  const scriptDir = await mkdtemp(join(home, 'fake-lark-'))
  const logPath = join(scriptDir, 'invocations.jsonl')
  const scriptPath = join(scriptDir, 'lark-cli.mjs')
  await writeFile(scriptPath, [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync } from 'node:fs'",
    `const logPath = ${JSON.stringify(logPath)}`,
    'const args = process.argv.slice(2)',
    "let stdin = ''",
    "if (args.includes('--content')) stdin = readFileSync(0, 'utf8')",
    'appendFileSync(logPath, JSON.stringify({ args, stdin }) + "\\n")',
    "if (args.includes('+threads-messages-list')) { process.stdout.write(JSON.stringify({ items: [{ message_id: 'om_host_e2e_latest' }] })); process.exit(0) }",
    "process.stdout.write(JSON.stringify({ ok: true }))",
  ].join('\n') + '\n', 'utf8')
  await chmod(scriptPath, 0o755)

  // No habo-assistant entry, no feishu-bot binding state and no gateway tool
  // exist in this home: the send must depend only on ctx.subprocess + the
  // locally configured lark-cli command and the explicit chat allowlist.
  const secondHost = await openRealHost({
    bundle: true,
    home,
    extraPatch: `- id: superagent-workbench
  config:
    notify:
      larkCli:
        transport: lark-cli
        command: ${JSON.stringify(scriptPath)}
        profile: ''
        chatAllowlist:
          - ${CHAT}
`,
  })
  try {
    assert.equal(
      secondHost.ctx.tools.get(modules.transport.FEISHU_SEND_TOOL_NAME),
      undefined,
      'this Host has no feishu_send_to_chat gateway tool',
    )
    const providedSender = secondHost.ctx.get(modules.send.NOTIFY_SENDER_SERVICE_NAME)
    assert.ok(providedSender, 'the plugin sender is provided')

    const event = needsHumanEvent(workspace, 'needs-human:01-first@blocked#9')
    const result = await providedSender.publish(event)
    assert.equal(result.results.length, 1, 'the workspace-switch target was found without a gateway binding')
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(result.results[0].code, undefined)

    const log = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line))
    assert.equal(log.length, 1, 'the fake lark-cli really ran once through ctx.subprocess')
    assert.equal(log[0].args.includes('+messages-send'), true)
    assert.equal(hostFlagValue(log[0].args, '--as'), 'bot')
    assert.equal(hostFlagValue(log[0].args, '--chat-id'), CHAT)
    assert.equal(hostFlagValue(log[0].args, '--msg-type'), 'post')
    assert.equal(hostFlagValue(log[0].args, '--content'), '-')
    assert.equal(log[0].args.includes('--markdown'), false)
    const key = hostFlagValue(log[0].args, '--idempotency-key')
    assert.ok(key !== undefined && key.length <= 50)
    const payload = JSON.parse(log[0].stdin)
    assert.equal(payload.zh_cn.title, '[Superagent needs a human] demo')
    assert.equal(payload.zh_cn.content[0][0].tag, 'md')
    const md = payload.zh_cn.content[0][0].text
    assert.match(md, /^\*\*Next step:\*\*/mu)
    assert.match(md, /^\*\*Reply options\*\*: reply `1`/mu)
    assert.doesNotMatch(md, /^## /mu, 'the heading is not repeated in the body')

    const saved = JSON.parse(await readFile(notificationFile, 'utf8'))
    assert.equal(Object.values(saved.lastSent)[0], event.stateVersion, 'the delivered version is recorded')
  } finally {
    await secondHost.close()
  }
})

test('a completed message is delivered as the fixed template with no model step', async () => {
  const { workspace } = await createFeatureWorkspace('completed-template')
  const runtime = await createRuntime(workspace)
  const calls = runtime.calls
  try {
    await subscribe(runtime, workspace)
    const event = completedEvent(workspace, 'completed:review-1')
    const result = await runtime.sender.publish(event)
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(calls.length, 1)
    const rendered = modules.send.renderNotification(event, 'en')
    const expectedPost = modules.lark.splitPostMarkdown(rendered)
    assert.equal(calls[0].title, expectedPost.title)
    assert.equal(calls[0].title, '[Superagent delivery complete] demo', 'the completed heading is the real post title')
    assert.equal(calls[0].markdown, expectedPost.body, 'the message body is the fixed template without its heading')
    assert.match(calls[0].markdown, /^- \*\*feature:\*\* `demo`$/mu)
    assert.match(calls[0].markdown, /^- \*\*What happened:\*\* all 1 tickets of this feature are done and overall review cycle 1 passed\.$/mu)
    assert.match(calls[0].markdown, /^- \*\*What you need to do:\*\* nothing to do; this delivery is complete\.$/mu)
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('the plugin provides one notification policy under superagentNotifyPolicy', () => {
  const provided = host.ctx.get(modules.policy.NOTIFY_POLICY_SERVICE_NAME)
  assert.ok(provided, 'the plugin provides the notification policy service')
  assert.equal(typeof provided.submit, 'function')
  assert.equal(typeof provided.tick, 'function')
})

async function registerFakeGateway(calls) {
  const { defineTool } = await import('@deepseek-ai/dsh-tools')
  return host.ctx.tools.register(defineTool({
    name: modules.transport.FEISHU_SEND_TOOL_NAME,
    description: 'Fake Feishu gateway used by the progress-notify policy host test.',
    parameters: {
      chat: { type: 'string', required: true },
      text: { type: 'string', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          chat: { type: 'string' },
          messageId: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `sent to ${String(value.chat)}` }],
    },
    async execute(args) {
      calls.push(args)
      return { ok: true, chat: args.chat, messageId: 'om_fake_policy_message' }
    },
  }))
}

test('a detected orchestrator failure reaches lark-cli urgently as a plain template for all five kinds', async () => {
  const { workspace } = await createFeatureWorkspace('orchestrator-failed')
  const runtime = await createRuntime(workspace)
  const calls = runtime.calls
  try {
    await subscribe(runtime, workspace)
    const kinds = ['launch-failed', 'run-start-failed', 'model-error', 'report-missing', 'contract-tag-missing']
    for (const [index, kind] of kinds.entries()) {
      const at = `2026-12-22T10:00:0${index}.000Z`
      const events = modules.events.detectNotificationEvents({
        workspace,
        feature: FEATURE,
        tickets: [],
        orchestratorFailure: { kind, message: `the orchestrator failed with ${kind}`, at },
      })
      assert.deepEqual(events.map(event => event.kind), ['run.orchestrator-failed'], kind)
      const result = await runtime.policy.submit(events[0])
      assert.equal(result.outcome, 'sent', `${kind} is sent immediately`)
    }
    assert.equal(calls.length, kinds.length)
    for (const [index, kind] of kinds.entries()) {
      assert.equal(calls[index].title, '[Superagent orchestrator failed] demo')
      assert.match(calls[index].markdown, new RegExp(`orchestrator failed \\(\`${kind}\`\\)`))
      assert.match(calls[index].markdown, new RegExp(`the orchestrator failed with ${kind}`))
      assert.match(calls[index].markdown, /^- \*\*What happened:\*\* /mu)
      assert.match(calls[index].markdown, /re-authorize or retry the run/u)
    }
    const replay = modules.events.detectNotificationEvents({
      workspace,
      feature: FEATURE,
      tickets: [],
      orchestratorFailure: {
        kind: 'contract-tag-missing',
        message: 'the orchestrator failed with contract-tag-missing',
        at: '2026-12-22T10:00:04.000Z',
      },
    })
    const duplicate = await runtime.policy.submit(replay[0])
    assert.equal(duplicate.outcome, 'suppressed')
    assert.equal(calls.length, kinds.length, 'the same orchestrator-failure record is not sent twice')
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('the coalescing window sends one message containing every event of one feature', async () => {
  const { workspace } = await createFeatureWorkspace('policy-coalesce')
  await addTicket(workspace, '02-second')
  const runtime = await createRuntime(workspace)
  const calls = runtime.calls
  try {
    await subscribe(runtime, workspace)
    await runtime.policy.submit(completedEvent(workspace, 'completed:review-2', ['01-first']))
    await runtime.policy.submit(completedEvent(workspace, 'completed:review-3', ['02-second']))

    const early = await runtime.policy.tick({ now: Date.parse(NOW) + 9 * 60_000 })
    assert.equal(early.sent.length, 0)
    assert.equal(calls.length, 0, 'nothing goes out before the ten-minute window expires')

    const due = await runtime.policy.tick({ now: Date.parse(NOW) + 10 * 60_000 })
    assert.equal(due.sent.length, 1, 'one coalesced message covers both events')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].title, '[Superagent progress summary] demo has 2 event(s)', 'the coalesced heading is the real post title')
    assert.match(calls[0].markdown, /^- \[\*\*delivery complete\*\*\] /mu, 'the event kind is a bold label')
    assert.match(calls[0].markdown, /^\*\*What you need to do:\*\*$/mu)
    assert.match(calls[0].markdown, /produced 2 event\(s\) inside the coalescing window/u)
    assert.match(calls[0].markdown, /01-first/u)
    assert.match(calls[0].markdown, /02-second/u)

    const state = await runtime.store.read()
    assert.equal(state.pending.length, 0)
    assert.equal(Object.keys(state.lastSent).length, 1, 'the coalesced send records the dedupe version')
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('the token bucket folds the seventh message into one digest delivered on the Host tick', async () => {
  const { workspace } = await createFeatureWorkspace('policy-bucket')
  const runtime = await createRuntime(workspace)
  const calls = runtime.calls
  try {
    const features = Array.from({ length: 7 }, (_, index) => `bucket-${index}`)
    for (const feature of features) await subscribe(runtime, workspace, feature)
    for (const feature of features) {
      await runtime.policy.submit({
        kind: 'run.needs-human',
        workspace,
        feature,
        stateVersion: `needs-human:${feature}-ticket@blocked#1`,
        tickets: [{
          id: `${feature}-ticket`,
          title: `${feature} ticket`,
          execution: 'blocked',
          file: `.scratch/${feature}/issues/${feature}-ticket.md`,
        }],
      })
    }

    assert.equal(calls.length, 6, 'the first six messages spend the per-chat bucket')
    const waiting = await runtime.store.read()
    assert.equal(waiting.pending.length, 1)
    assert.equal(waiting.pending[0].reason, 'rate-limit')

    const tick = await runtime.policy.tick({ now: Date.parse(NOW) + 10 * 60_000 })
    assert.equal(tick.digests.length, 1)
    assert.equal(calls.length, 7)
    assert.match(calls[6].markdown, /folded into this single digest/u)
    assert.match(calls[6].markdown, /bucket-6-ticket/u)
    assert.equal((await runtime.store.read()).pending.length, 0)
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('quiet hours deliver needs-human at night and exactly one digest on the 08:00 tick', async () => {
  const { workspace } = await createFeatureWorkspace('policy-quiet-hours')
  const night = Date.parse('2026-12-21T23:30:00+08:00')
  const morning = Date.parse('2026-12-22T08:00:00+08:00')
  const runtime = await createRuntime(workspace, { now: night })
  const calls = runtime.calls
  try {
    await subscribe(runtime, workspace)
    const human = await runtime.policy.submit(needsHumanEvent(workspace, 'needs-human:01-first@blocked#5'))
    assert.equal(human.outcome, 'sent', 'needs-human is still immediate at night')
    assert.equal(calls.length, 1)

    await runtime.policy.submit(completedEvent(workspace, 'completed:review-2'))
    await runtime.policy.submit({
      kind: 'batch.advanced',
      workspace,
      feature: FEATURE,
      stateVersion: 'batch:batch-1:pass',
      tickets: [{
        id: '02-second',
        title: 'Second ticket',
        execution: 'done',
        file: `.scratch/${FEATURE}/issues/02-second.md`,
      }],
      batch: { batchId: 'batch-1' },
    })
    assert.equal(calls.length, 1, 'the other kinds wait at night')

    const waiting = await runtime.store.read()
    assert.equal(waiting.pending.length, 2)
    assert.ok(waiting.pending.every(entry => entry.reason === 'quiet-hours'))
    assert.ok(waiting.pending.every(entry => entry.dueAt === new Date(morning).toISOString()))

    runtime.clock.now = morning
    const early = await runtime.policy.tick({ now: morning - 60_000 })
    assert.equal(early.sent.length, 0, 'nothing goes out before 08:00')
    assert.equal(calls.length, 1)

    const tick = await runtime.policy.tick({ now: morning })
    assert.equal(tick.digests.length, 1, 'one digest covers both night events')
    assert.equal(calls.length, 2)
    assert.match(calls[1].title, /^\[Superagent event digest\] /u, 'the digest heading is the real post title')
    assert.match(calls[1].markdown, /^- \[\*\*delivery complete\*\*\] /mu)
    assert.match(calls[1].markdown, /^- \[\*\*batch advanced\*\*\] /mu)
    assert.match(calls[1].markdown, /^\*\*What you need to do:\*\*$/mu)
    assert.match(calls[1].markdown, /folded into this single digest/u)
    assert.match(calls[1].markdown, /feature demo/u)
    assert.equal((await runtime.store.read()).pending.length, 0)
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('the panel notify command and superagent_notify resolve the controller gateway-bot p2p binding', async () => {
  const { workspace: rawWorkspace } = await createFeatureWorkspace('notify-wiring')
  const workspace = await realpath(rawWorkspace)
  const controllerSessionId = 'notify-wiring-controller'
  const dlSessionId = 'notify-wiring-domain-lead'
  const stateDir = join(host.home, 'feishu-bot-wiring')
  const botOpenId = 'ou_wiring_bot'
  const chatId = 'oc_wiring_p2p'
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'binding-state.v2.jsonl'), `${JSON.stringify({
    botId: botOpenId,
    op: 'bind',
    key: chatId,
    chatId,
    sessionId: controllerSessionId,
    source: 'manual',
    at: 1,
    state: 'active',
  })}\n`, 'utf8')
  await writeFile(join(stateDir, 'chats.json'), JSON.stringify({ [chatId]: { kind: 'p2p' } }), 'utf8')

  const dataDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  const at = '2026-12-22T00:00:00.000Z'
  await writeFile(join(dataDir, 'workspaces.json'), JSON.stringify({
    version: 1,
    workspaces: {
      [workspace]: {
        root: workspace,
        title: 'notify wiring',
        initEligible: false,
        origin: 'imported',
        planningSessionId: dlSessionId,
        createdAt: at,
        updatedAt: at,
      },
    },
  }), 'utf8')
  await writeFile(join(dataDir, 'portfolio-controller.json'), JSON.stringify({
    version: 1,
    controller: { sessionId: controllerSessionId, name: 'portfolio-controller' },
  }), 'utf8')

  // The profile has no habo-assistant entry. Give the real Cordis loader an
  // ACTIVE fake gateway config so `configuredFeishuGateway(ctx)` finds the
  // binding-state files above (the rest of the entry list stays untouched).
  const loader = host.ctx.loader
  const originalEntries = loader.entries.bind(loader)
  const gatewayEntry = {
    options: { id: 'habo-assistant', name: 'habo-assistant', config: { botOpenId, stateDir } },
    // FiberState.ACTIVE is a const-enum member (2); the package exports no runtime value.
    fiber: { state: 2, effectiveConfig: { botOpenId, stateDir } },
  }
  Object.defineProperty(loader, 'entries', {
    configurable: true,
    writable: true,
    value: function* () {
      yield gatewayEntry
      yield* originalEntries()
    },
  })

  const controllerHandle = await host.ctx.agents.create({
    sessionId: controllerSessionId,
    meta: { cwd: host.home },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  const dlHandle = await host.ctx.agents.create({
    sessionId: dlSessionId,
    meta: { cwd: workspace },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })

  try {
    const before = await callPanel(host.ctx, controllerHandle.agent, {
      action: 'notify-status',
      workspace,
      feature: FEATURE,
    })
    assert.equal(before.ok, true, before.text)
    assert.equal(before.value.bound, true)
    assert.deepEqual(before.value.target, {
      sessionId: controllerSessionId,
      conversation: { chatId },
    })
    assert.deepEqual(before.value.subscriptions, [])

    const tool = await callTool(host.ctx, dlHandle.agent, 'superagent_notify', {
      action: 'on',
      feature: FEATURE,
      by: 'human',
    })
    assert.equal(tool.isError, false, tool.text)
    assert.match(tool.text, /Notifications are on/)
    const wire = tool.result.value
    assert.equal(wire.subscription.chatId, chatId)
    assert.equal(wire.subscription.by, 'human')

    const status = await callPanel(host.ctx, dlHandle.agent, {
      action: 'notify-status',
      workspace,
      feature: FEATURE,
    })
    assert.equal(status.ok, true, status.text)
    assert.equal(status.value.bound, true)
    assert.equal(status.value.target.sessionId, controllerSessionId)
    assert.equal(status.value.target.conversation.chatId, chatId)
    assert.equal(status.value.subscriptions.length, 1)
    assert.equal(status.value.subscriptions[0].chatId, chatId)
    assert.equal(status.value.subscriptions[0].by, 'human')

    const stored = JSON.parse(await readFile(join(dataDir, 'notifications.json'), 'utf8'))
    assert.equal(stored.subscriptions.length, 1)
    assert.equal(stored.subscriptions[0].chatId, chatId)
    assert.equal(stored.subscriptions[0].by, 'human')

    const off = await callPanel(host.ctx, dlHandle.agent, {
      action: 'notify-off',
      workspace,
      feature: FEATURE,
    })
    assert.equal(off.ok, true, off.text)
    assert.equal(off.value.removed.length, 1)
    assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'notifications.json'), 'utf8')).subscriptions, [])

    const on = await callPanel(host.ctx, dlHandle.agent, {
      action: 'notify-on',
      workspace,
      feature: FEATURE,
    })
    assert.equal(on.ok, true, on.text)
    assert.equal(on.value.subscription.chatId, chatId)
    assert.equal(on.value.subscription.by, 'human')

    // The panel-only workspace master switch resolves and stores the same
    // controller gateway-bot p2p target; notify-status reports it together
    // with each default-on feature switch and the effective AND value.
    const workspaceOn = await callPanel(host.ctx, controllerHandle.agent, {
      action: 'notify-workspace',
      workspace,
      enabled: true,
    })
    assert.equal(workspaceOn.ok, true, workspaceOn.text)
    assert.equal(workspaceOn.value.workspaceSwitch, true)
    assert.deepEqual(workspaceOn.value.target, {
      sessionId: controllerSessionId,
      conversation: { chatId },
    })
    const switched = await callPanel(host.ctx, dlHandle.agent, {
      action: 'notify-status',
      workspace,
    })
    assert.equal(switched.ok, true, switched.text)
    assert.equal(switched.value.workspaceSwitch, true)
    assert.deepEqual(switched.value.featureSwitches, [
      { feature: FEATURE, enabled: true, effective: true },
    ])
    const storedSwitch = JSON.parse(await readFile(join(dataDir, 'notifications.json'), 'utf8'))
    assert.deepEqual(storedSwitch.workspaceSwitches, [{
      workspace,
      enabled: true,
      chatId,
    }])

    const workspaceOff = await callPanel(host.ctx, controllerHandle.agent, {
      action: 'notify-workspace',
      workspace,
      enabled: false,
    })
    assert.equal(workspaceOff.ok, true, workspaceOff.text)
    assert.equal(workspaceOff.value.workspaceSwitch, false)
    const switchedOff = await callPanel(host.ctx, dlHandle.agent, {
      action: 'notify-status',
      workspace,
    })
    assert.equal(switchedOff.value.workspaceSwitch, false)
    assert.deepEqual(switchedOff.value.featureSwitches, [
      { feature: FEATURE, enabled: true, effective: false },
    ])
  } finally {
    Reflect.deleteProperty(loader, 'entries')
    await controllerHandle.dispose()
    await dlHandle.dispose()
  }
})

async function readNotifyRoute(query) {
  const url = new URL(`http://webserver${'/superagent-workbench/api/read'}`)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  const response = await host.ctx.webServer.readResource(
    new Request(url.toString(), { method: 'GET' }),
    host.ctx.connection.browserPeer,
  )
  const text = await response.text()
  let value
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  return { status: response.status, text, value }
}

test('the read route serves notification reads through the real service without command records', async () => {
  const { workspace: rawWorkspace } = await createFeatureWorkspace('notify-read-route')
  const workspace = await realpath(rawWorkspace)
  const controllerSessionId = 'notify-read-route-controller'
  const dlSessionId = 'notify-read-route-domain-lead'
  const dataDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  const at = '2026-12-24T00:00:00.000Z'
  await writeFile(join(dataDir, 'workspaces.json'), JSON.stringify({
    version: 1,
    workspaces: {
      [workspace]: {
        root: workspace,
        title: 'notify read route',
        initEligible: false,
        origin: 'imported',
        planningSessionId: dlSessionId,
        createdAt: at,
        updatedAt: at,
      },
    },
  }), 'utf8')
  await writeFile(join(dataDir, 'portfolio-controller.json'), JSON.stringify({
    version: 1,
    controller: { sessionId: controllerSessionId, name: 'portfolio-controller' },
  }), 'utf8')

  // Seed one subscription through the real notification store so the read
  // route has to resolve the same service the panel command uses.
  const notificationFile = join(dataDir, 'notifications.json')
  const notificationStore = new modules.store.NotificationStore(notificationFile)
  await notificationStore.run(state => modules.store.subscribe(state, {
    chatId: 'oc_notify_read_route',
    workspace,
    feature: FEATURE,
    by: 'human',
    at,
  }))
  const seeded = await readFile(notificationFile, 'utf8')

  const controllerHandle = await host.ctx.agents.create({
    sessionId: controllerSessionId,
    meta: { cwd: host.home },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  const dlHandle = await host.ctx.agents.create({
    sessionId: dlSessionId,
    meta: { cwd: workspace },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })

  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const probe = await readNotifyRoute({ sessionId: 'probe', action: 'overview' })
      if (probe.value !== undefined) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const commandCount = async agent => (await agent.session.readEvents())
      .filter(event => event.type === 'command/run').length
    const before = await Promise.all([
      commandCount(controllerHandle.agent),
      commandCount(dlHandle.agent),
    ])

    const controllerStatus = await readNotifyRoute({
      sessionId: controllerSessionId,
      action: 'notify-status',
      workspace,
    })
    assert.equal(controllerStatus.status, 200, controllerStatus.text)
    assert.equal(controllerStatus.value.action, 'status')
    assert.equal(controllerStatus.value.workspace, workspace)
    assert.equal(controllerStatus.value.subscriptions.length, 1)
    assert.equal(controllerStatus.value.subscriptions[0].feature, FEATURE)
    assert.equal(controllerStatus.value.subscriptions[0].chatId, 'oc_notify_read_route')

    const dlStatus = await readNotifyRoute({
      sessionId: dlSessionId,
      action: 'notify-status',
      workspace,
    })
    assert.equal(dlStatus.status, 200, dlStatus.text)
    assert.deepEqual(dlStatus.value, controllerStatus.value, 'both allowed roles get the command JSON')

    const refused = await readNotifyRoute({
      sessionId: controllerSessionId,
      action: 'notify-quiet-hours',
    })
    assert.equal(refused.status, 200, refused.text)
    assert.equal(refused.value.action, 'quiet-hours')
    const refusedLead = await readNotifyRoute({
      sessionId: dlSessionId,
      action: 'notify-quiet-hours',
    })
    assert.equal(refusedLead.status, 403, refusedLead.text)
    assert.equal(refusedLead.value.error.code, 'not-main-session')

    const after = await Promise.all([
      commandCount(controllerHandle.agent),
      commandCount(dlHandle.agent),
    ])
    assert.deepEqual(after, before, 'the notification read route writes no command/run records')
    assert.equal(
      await readFile(notificationFile, 'utf8'),
      seeded,
      'the read route reads the notification state without writing it',
    )
  } finally {
    await controllerHandle.dispose()
    await dlHandle.dispose()
  }
})


test('the Host notification observer assembles the real ticket, run and review state', async () => {
  const observer = host.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
  assert.ok(observer, 'the plugin provides the notification observer service')
  assert.equal(typeof observer.buildObservation, 'function')
  assert.equal(typeof observer.observe, 'function')
  assert.equal(typeof observer.reconcile, 'function')

  const { workspace } = await createFeatureWorkspace('observer-assemble')
  await writeFile(
    join(workspace, '.scratch', FEATURE, 'issues', '01-first.md'),
    ticketBody('01', 'first ticket').replace('**Execution:** pending', '**Execution:** done'),
    'utf8',
  )
  const dataDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  const key = `${workspace}\u0000${FEATURE}`
  await writeFile(join(dataDir, 'runs.json'), JSON.stringify({
    version: 1,
    sessions: {},
    leases: {},
    runs: {
      [key]: {
        workspace,
        feature: FEATURE,
        planningSessionId: 'observer-main',
        status: 'completed',
        startedAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:01:00.000Z',
        maxConcurrent: 1,
        tasks: {},
      },
    },
  }), 'utf8')
  await writeFile(join(dataDir, 'reviews.json'), JSON.stringify({
    version: 1,
    reviews: {
      [key]: {
        workspace,
        feature: FEATURE,
        reviewer: 'main-controller',
        reviewerKind: 'main-controller',
        verdict: 'pass',
        summary: 'the feature meets the spec',
        findings: [],
        findingTaskIds: [],
        reviewedTaskIds: ['demo/01'],
        cycle: 1,
        recordedAt: '2026-12-22T00:02:00.000Z',
        file: `.scratch/${FEATURE}/reviews/main-controller.md`,
        referenceTaskId: 'demo/01',
        requestFingerprint: 'fingerprint-1',
      },
    },
  }), 'utf8')

  const observation = await observer.buildObservation(workspace, FEATURE)
  assert.equal(observation.workspace, workspace)
  assert.deepEqual(observation.tickets.map(ticket => [ticket.id, ticket.execution]), [['demo/01', 'done']])
  assert.equal(observation.run?.status, 'completed')
  assert.equal(observation.review?.verdict, 'pass')
  assert.equal(observation.review?.cycle, 1)
  assert.deepEqual(
    modules.events.detectNotificationEvents(observation).map(event => event.kind),
    ['run.completed'],
  )

  const observed = await observer.observe(workspace, FEATURE)
  assert.deepEqual(observed.events.map(event => event.kind), ['run.completed'])
  assert.equal(observed.results.length, 1)
})

test('a ticket blocked transition calls the installed observer after the write succeeded', async () => {
  const observer = host.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
  const observed = []
  const rawObserve = observer.observe
  observer.observe = async function (workspace, feature, options) {
    observed.push({ workspace, feature })
    return await rawObserve.call(this, workspace, feature, options)
  }

  const base = await mkdtemp(join(host.home, 'observer-hook-'))
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, {
    title: 'observer hook workbench',
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/observer-hook' }],
  })
  const handle = await host.ctx.agents.create({
    sessionId: 'observer-hook-main',
    meta: { cwd: base },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  try {
    const entered = await callTool(host.ctx, handle.agent, 'superagent_workspace', {
      action: 'enter',
      path: workspace,
    })
    assert.equal(entered.isError, false, entered.text)
    const issues = join(workspace, '.scratch', FEATURE, 'issues')
    await mkdir(issues, { recursive: true })
    await writeFile(join(issues, '01-first.md'), ticketBody('01', 'first ticket')
      .replace('**Execution:** pending', '**Execution:** running\n\n**Worker:** worker-1'), 'utf8')

    const blocked = await callTool(host.ctx, handle.agent, 'superagent_task', {
      action: 'set_execution',
      feature: FEATURE,
      task: 'demo/01',
      state: 'blocked',
    })
    assert.equal(blocked.isError, false, blocked.text)
    await waitFor(
      () => observed.some(call => call.workspace === workspace && call.feature === FEATURE),
      'the blocked ticket transition to call the notification observer',
    )
  } finally {
    observer.observe = rawObserve
    await handle.dispose()
  }
})

test('the first Host boot silently seeds the completed baseline; a restart stays quiet and a change is submitted', async () => {
  const home = await mkdtemp(join(host.home, 'observer-reconcile-home-'))
  const workspace = join(home, 'workspace')
  await mkdir(join(workspace, '.scratch', FEATURE, 'issues'), { recursive: true })
  await writeFile(
    join(workspace, '.scratch', FEATURE, 'issues', '01-first.md'),
    ticketBody('01', 'first ticket').replace('**Execution:** pending', '**Execution:** done'),
    'utf8',
  )
  const dataDir = join(home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  const key = `${workspace}\u0000${FEATURE}`
  const chatId = 'oc_observer_seed_chat'
  const at = '2026-12-22T00:00:00.000Z'
  await writeFile(join(dataDir, 'notifications.json'), JSON.stringify({
    version: 1,
    subscriptions: [{ chatId, workspace, feature: FEATURE, by: 'human', at }],
    workspaceSwitches: [{ workspace, enabled: true, chatId }],
    featureSwitches: [],
    lastSent: {},
    bucket: {},
    pending: [],
  }), 'utf8')
  await writeFile(join(dataDir, 'runs.json'), JSON.stringify({
    version: 1,
    sessions: {},
    leases: {},
    runs: {
      [key]: {
        workspace,
        feature: FEATURE,
        planningSessionId: 'observer-seed-main',
        status: 'completed',
        startedAt: at,
        updatedAt: '2026-12-22T00:01:00.000Z',
        maxConcurrent: 1,
        tasks: {},
      },
    },
  }), 'utf8')
  const passReview = (cycle) => ({
    workspace,
    feature: FEATURE,
    reviewer: 'main-controller',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: 'the feature meets the spec',
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: ['demo/01'],
    cycle,
    recordedAt: '2026-12-22T00:02:00.000Z',
    file: `.scratch/${FEATURE}/reviews/main-controller.md`,
    referenceTaskId: 'demo/01',
    requestFingerprint: `fingerprint-${cycle}`,
  })
  await writeFile(join(dataDir, 'reviews.json'), JSON.stringify({
    version: 1,
    reviews: { [key]: passReview(1) },
  }), 'utf8')

  let seededBaseline
  const first = await openRealHost({ bundle: true, home, keepHome: true })
  try {
    seededBaseline = JSON.parse(await readFile(join(dataDir, 'notifications.json'), 'utf8'))
    assert.deepEqual(seededBaseline.lastSent, {
      [JSON.stringify([chatId, workspace, FEATURE, 'run.completed'])]: 'completed:review-1',
    }, 'the first wiring run records the baseline state version as seen')
    assert.equal(seededBaseline.pending.length, 0, 'the baseline seed sends and buffers nothing')
    assert.deepEqual(seededBaseline.bucket, {})
  } finally {
    await first.close()
  }

  const second = await openRealHost({ bundle: true, home })
  try {
    const restarted = JSON.parse(await readFile(join(dataDir, 'notifications.json'), 'utf8'))
    assert.deepEqual(restarted.lastSent, seededBaseline.lastSent, 'a restart does not treat the baseline as new')
    assert.equal(restarted.pending.length, 0)

    // A real change is the only thing reconcile may submit after the seed.
    await writeFile(join(dataDir, 'reviews.json'), JSON.stringify({
      version: 1,
      reviews: { [key]: passReview(2) },
    }), 'utf8')
    const observer = second.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
    assert.ok(observer)
    const changed = await observer.reconcile()
    assert.equal(changed.seeded, false)
    assert.equal(changed.seededVersions, 0)
    assert.equal(changed.submitted, 1, 'the changed state version is submitted to the policy')
  } finally {
    await second.close()
  }
})

async function findingsWorkspace(label) {
  const { workspace } = await createFeatureWorkspace(label)
  await writeFile(
    join(workspace, '.scratch', FEATURE, 'issues', '01-first.md'),
    ticketBody('01', 'first ticket').replace('**Execution:** pending', '**Execution:** done'),
    'utf8',
  )
  await writeFile(
    join(workspace, '.scratch', FEATURE, 'issues', '02-draft.md'),
    ticketBody('02', 'draft follow-up').replace('**Execution:** pending', '**Execution:** draft'),
    'utf8',
  )
  const dataDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  const key = `${workspace}\u0000${FEATURE}`
  await writeFile(join(dataDir, 'runs.json'), JSON.stringify({
    version: 1,
    sessions: {},
    leases: {},
    runs: {
      [key]: {
        workspace,
        feature: FEATURE,
        planningSessionId: 'findings-main',
        status: 'needs-decision',
        stopReason: 'review-findings',
        stopMessage: 'the overall review recorded findings; a human decision is needed',
        startedAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:01:00.000Z',
        maxConcurrent: 1,
        tasks: {},
      },
    },
  }), 'utf8')
  await writeFile(join(dataDir, 'reviews.json'), JSON.stringify({
    version: 1,
    reviews: {
      [key]: {
        workspace,
        feature: FEATURE,
        reviewer: 'main-controller',
        reviewerKind: 'main-controller',
        verdict: 'findings',
        summary: 'the feature still needs one follow-up ticket',
        findings: ['the draft follow-up is not finalised'],
        findingTaskIds: ['demo/02'],
        reviewedTaskIds: ['demo/01'],
        cycle: 3,
        recordedAt: '2026-12-22T00:02:00.000Z',
        file: `.scratch/${FEATURE}/reviews/main-controller.md`,
        referenceTaskId: 'demo/01',
        requestFingerprint: 'findings-fingerprint-3',
      },
    },
  }), 'utf8')
  const observer = host.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
  const observation = await observer.buildObservation(workspace, FEATURE)
  return { workspace, events: modules.events.detectNotificationEvents(observation) }
}

test('review findings and draft tickets are observed as one deferred needs-human event, windowed and deduped', async () => {
  const { workspace, events } = await findingsWorkspace('findings-window')
  const runtime = await createRuntime(workspace, { now: Date.parse(NOW) })
  const calls = runtime.calls
  try {
    assert.equal(events.length, 1)
    assert.equal(events[0].kind, 'run.needs-human')
    assert.equal(events[0].deferred, true)
    assert.equal(events[0].review?.verdict, 'findings')
    assert.equal(events[0].review?.cycle, 3)
    assert.deepEqual(events[0].tickets.map(ticket => ticket.id), ['demo/02'])
    assert.deepEqual(events[0].tickets.map(ticket => ticket.execution), ['draft'])
    assert.match(events[0].stateVersion, /review@findings@cycle-3/u)
    assert.doesNotMatch(events[0].stateVersion, /demo\/02@draft#0/u,
      'the draft set is context on the findings reminder, not its state version')

    await subscribe(runtime, workspace)
    const submitted = await runtime.policy.submit(events[0])
    assert.equal(submitted.outcome, 'buffered')
    assert.equal(calls.length, 0, 'the deferred needs-human state is not sent immediately by day')

    const waiting = await runtime.store.read()
    assert.equal(waiting.pending.length, 1)
    assert.equal(waiting.pending[0].eventKind, 'run.needs-human')
    assert.equal(waiting.pending[0].stateVersion, events[0].stateVersion)
    assert.equal(waiting.pending[0].dueAt, new Date(Date.parse(NOW) + 10 * 60_000).toISOString())

    const repeated = await runtime.policy.submit(events[0])
    assert.equal(repeated.buffered, 0, 'the same deferred needs-human state does not buffer twice')
    assert.equal((await runtime.store.read()).pending.length, 1)

    const due = await runtime.policy.tick({ now: Date.parse(NOW) + 10 * 60_000 })
    assert.equal(due.sent.length, 1)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].title, '[Superagent needs a human] demo')
    assert.match(calls[0].markdown, /demo\/02/u)
    assert.match(calls[0].markdown, /draft follow-up/u)
    assert.match(calls[0].markdown, /^- overall review findings \(cycle 3\)$/mu)
    assert.match(calls[0].markdown, /^\*\*Reply options\*\*/mu)
    assert.match(calls[0].markdown, /The overall review findings \(cycle 3\)/u, 'the options name this review cycle')
    assert.match(calls[0].markdown, /^1\. \*\*Act on the suggestion\*\*/mu)
    assert.doesNotMatch(calls[0].markdown, /^Entry: |\.scratch\/|\/Users\//mu, 'no local entry path')
    assert.equal((await runtime.store.read()).pending.length, 0)

    assert.equal((await runtime.policy.submit(events[0])).outcome, 'suppressed')
    assert.equal(calls.length, 1, 'the sent state version is not re-sent')
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('a blocked reminder ignores draft churn and still notifies for a different blocked state on the Host', async () => {
  const { workspace } = await createFeatureWorkspace('blocked-draft-dedupe')
  const issues = join(workspace, '.scratch', FEATURE, 'issues')
  const blockedBody = ticketBody('01', 'first ticket')
    .replace('**Execution:** pending', '**Execution:** blocked')
    + '\n## Executions\n\n<!-- Execution reports append below this line. -->\n\n'
    + '### Execution 1\n\n'
    + '- **Status:** blocked\n'
    + '- **Worker:** worker-1\n'
    + '- **Reference:** integration-conflict:demo/01\n'
    + '- **Summary:** the merge of task/01 conflicted in src/a.ts\n'
    + '- **Unresolved:** resolve the conflict in src/a.ts\n'
    + '- **Continuation:** resolve the conflict, then requeue the integration\n'
  await writeFile(join(issues, '01-first.md'), blockedBody, 'utf8')
  await writeFile(
    join(issues, '02-draft.md'),
    ticketBody('02', 'draft follow-up').replace('**Execution:** pending', '**Execution:** draft'),
    'utf8',
  )

  const observer = host.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
  const observation = await observer.buildObservation(workspace, FEATURE)
  const events = modules.events.detectNotificationEvents(observation)
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'run.needs-human')
  assert.equal(events[0].deferred, undefined, 'a blocked ticket stays on the immediate needs-human path')
  assert.deepEqual(events[0].tickets.map(ticket => ticket.id), ['demo/01', 'demo/02'])
  assert.equal(events[0].tickets[0].blockedCause, 'integration-conflict')
  assert.equal(events[0].tickets[0].lastExecutionSummary, 'the merge of task/01 conflicted in src/a.ts')
  assert.match(events[0].stateVersion, /demo\/01@blocked#1/u)
  assert.doesNotMatch(events[0].stateVersion, /draft/u, 'the draft set does not version a blocked reminder')

  const runtime = await createRuntime(workspace, { now: Date.parse(NOW) })
  const calls = runtime.calls
  try {
    await subscribe(runtime, workspace)
    const first = await runtime.policy.submit(events[0])
    assert.equal(first.outcome, 'sent')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].title, '[Superagent needs a human] demo')
    assert.match(calls[0].markdown, /merge conflict \(integration-conflict\)/u)
    assert.match(calls[0].markdown, /the merge of task\/01 conflicted in src\/a\.ts/u)
    assert.match(calls[0].markdown, /requeue_integration/u)
    assert.match(calls[0].markdown, /^\*\*Reply options\*\*/mu)
    assert.match(calls[0].markdown, /^1\. \*\*Act on the suggestion\*\*: Resolve the conflict and `requeue_integration`; the ticket returns to `review`/mu)
    assert.match(calls[0].markdown, /^2\. \*\*Decline\*\*: Do not act on the suggestion;.*`cancel`/mu)
    assert.doesNotMatch(calls[0].markdown, /^Entry: |\.scratch\/|\/Users\//mu, 'no local entry path')

    // Finalising the draft keeps the same blocked state version: no second send.
    await writeFile(
      join(issues, '02-draft.md'),
      ticketBody('02', 'draft follow-up').replace('**Execution:** pending', '**Execution:** pending'),
      'utf8',
    )
    const finalised = modules.events.detectNotificationEvents(
      await observer.buildObservation(workspace, FEATURE),
    )
    assert.equal(finalised[0].stateVersion, events[0].stateVersion)
    assert.equal((await runtime.policy.submit(finalised[0])).outcome, 'suppressed')
    assert.equal(calls.length, 1)

    // A different draft set is still context on the same blocked reminder.
    await writeFile(
      join(issues, '03-draft.md'),
      ticketBody('03', 'another draft').replace('**Execution:** pending', '**Execution:** draft'),
      'utf8',
    )
    const withAnother = modules.events.detectNotificationEvents(
      await observer.buildObservation(workspace, FEATURE),
    )
    assert.equal(withAnother[0].stateVersion, events[0].stateVersion)
    assert.equal((await runtime.policy.submit(withAnother[0])).outcome, 'suppressed')
    assert.equal(calls.length, 1)

    // A new execution entry is a different blocked state and notifies again.
    await writeFile(
      join(issues, '01-first.md'),
      blockedBody
        + '\n### Execution 2\n\n'
        + '- **Status:** blocked\n'
        + '- **Worker:** worker-1\n'
        + '- **Reference:** integration-conflict:demo/01\n'
        + '- **Summary:** the conflict is still unresolved in src/a.ts\n'
        + '- **Unresolved:** resolve the conflict in src/a.ts\n'
        + '- **Continuation:** resolve the conflict, then requeue the integration\n',
      'utf8',
    )
    const changed = modules.events.detectNotificationEvents(
      await observer.buildObservation(workspace, FEATURE),
    )
    assert.notEqual(changed[0].stateVersion, events[0].stateVersion)
    assert.equal((await runtime.policy.submit(changed[0])).outcome, 'sent')
    assert.equal(calls.length, 2)
    assert.match(calls[1].markdown, /still unresolved/u)
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('review findings and draft tickets wait for the morning digest in quiet hours on the Host', async () => {
  const { workspace, events } = await findingsWorkspace('findings-quiet-hours')
  const night = Date.parse('2026-12-22T23:30:00+08:00')
  const morning = Date.parse('2026-12-23T08:00:00+08:00')
  const runtime = await createRuntime(workspace, { now: night })
  const calls = runtime.calls
  try {
    assert.equal(events.length, 1)
    assert.equal(events[0].kind, 'run.needs-human')
    assert.equal(events[0].deferred, true)
    await subscribe(runtime, workspace)
    assert.equal((await runtime.policy.submit(events[0])).outcome, 'buffered')
    assert.equal(calls.length, 0, 'nothing is sent immediately during quiet hours')

    const waiting = await runtime.store.read()
    assert.equal(waiting.pending.length, 1)
    assert.equal(waiting.pending[0].reason, 'quiet-hours')
    assert.equal(waiting.pending[0].dueAt, new Date(morning).toISOString())

    const early = await runtime.policy.tick({ now: morning - 60_000 })
    assert.equal(early.sent.length + early.digests.length, 0, 'nothing goes out before digestAt')
    assert.equal(calls.length, 0)

    const due = await runtime.policy.tick({ now: morning })
    assert.equal(due.digests.length, 1, 'exactly one morning digest covers the waiting state')
    assert.equal(calls.length, 1)
    assert.match(calls[0].title, /^\[Superagent event digest\] /u)
    assert.match(calls[0].markdown, /folded into this single digest/u)
    assert.match(calls[0].markdown, /demo\/02/u)
    assert.match(calls[0].markdown, /^\*\*Reply options\*\*/mu, 'the quiet-hours digest still ends with reply options')
    assert.match(calls[0].markdown, /^1\. \*\*Act on the suggestion\*\*/mu)
    assert.equal((await runtime.store.read()).pending.length, 0)

    assert.equal((await runtime.policy.submit(events[0])).outcome, 'suppressed')
    assert.equal(calls.length, 1, 'the morning digest state version is not re-sent')
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('the controller whitelist lets the notification transport reach feishu_send_to_chat while other tools stay refused', async () => {
  const calls = []
  const disposeGateway = await registerFakeGateway(calls)
  const controllerSessionId = 'notify-allowlist-controller'
  const dataDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(dataDir, 'portfolio-controller.json'), JSON.stringify({
    version: 1,
    controller: { sessionId: controllerSessionId, name: 'portfolio-controller' },
  }), 'utf8')
  const controllerHandle = await host.ctx.agents.create({
    sessionId: controllerSessionId,
    meta: { cwd: host.home },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  try {
    // The worker-policy agent/created listener loads the durable controller
    // identity asynchronously. Probe a non-allowlisted tool until the exact
    // Session is recognized as the controller role.
    let refusal
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      refusal = await callTool(host.ctx, controllerHandle.agent, 'superagent_task', { action: 'list' })
      if (refusal.result.error?.info?.code === 'PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED') break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(refusal.isError, true)
    assert.equal(refusal.result.error?.info?.code, 'PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED',
      'a tool outside the controller whitelist is still refused')

    const transport = modules.transport.createToolNotifyTransport({
      tools: host.ctx.tools,
      agent: controllerHandle.agent,
    })
    const delivered = await transport.send({ chatId: CHAT, text: 'controller notification' })
    assert.deepEqual(delivered, { delivered: true },
      'the controller Session reaches the gateway instead of PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], { chat: CHAT, text: 'controller notification' })
  } finally {
    disposeGateway()
    await controllerHandle.dispose()
  }
})
