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
    card: await load('notification-card.js'),
    send: await load('notification-send.js'),
    store: await load('notification-store.js'),
    transport: await load('notification-transport.js'),
    lark: await load('notification-lark.js'),
    decisions: await load('human-decisions.js'),
    repairs: await load('repair-requests.js'),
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
      } else if (hostFlagValue(argv, '--msg-type') === 'interactive') {
        // Card 2.0 messages carry the JSON document on stdin. `card` is the
        // raw parsed card; `title` / `markdown` mirror what the assertions on
        // post messages read, limited to the main card header and the
        // top-level markdown elements (never the collapsed technical panel).
        const card = JSON.parse(text)
        message.card = card
        message.title = card.header?.title?.content
        const cardElements = card.body?.elements ?? []
        message.markdown = cardElements
          .filter(element => element.tag === 'markdown')
          .map(element => element.content ?? '')
          .join('\n')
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
  // The default Host transport routes a message with a `card` to the
  // interactive card channel and everything else to the post transport. The
  // runtime mirrors that default so display-only cards are observable here.
  const larkOptions = {
    subprocess: fakeLark,
    command: 'lark-cli',
    profile: options.profile ?? '',
    chatAllowlist: options.chatAllowlist ?? [CHAT],
    timeoutMs: 2_000,
  }
  const transport = modules.card.createCardRoutingNotifyTransport(
    modules.lark.createLarkCliNotifyTransport(larkOptions),
    modules.card.createLarkCliInteractiveCardTransport(larkOptions),
  )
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

function completedEvent(workspace, version) {
  return {
    kind: 'run.completed',
    workspace,
    feature: FEATURE,
    stateVersion: version,
    tickets: [],
    review: { verdict: 'pass', cycle: Number(version.split('-').at(-1) ?? 1) },
    delivery: {
      title: '登录改造已完成',
      summary: '新的登录流程已经上线，旧入口仍然可用。',
    },
  }
}

/**
 * A hand-built deferred needs-human state; `deferred` still takes the
 * coalescing window even though detection produces no such event any more.
 */
function deferredHumanEvent(workspace, cycle) {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: `needs-human:review@findings@cycle-${cycle}`,
    tickets: [{
      id: '02-draft',
      title: 'Draft follow-up',
      execution: 'draft',
      file: `.scratch/${FEATURE}/issues/02-draft.md`,
    }],
    review: { verdict: 'findings', cycle },
    deferred: true,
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

/**
 * One escalated human decision request: the only production needs-human event
 * (human-friendly-notifications/02). The body is the written title plus four
 * lines and nothing else.
 */
function needsHumanEvent(workspace, version) {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: version,
    itemKey: 'decision:hd-host-01',
    tickets: [],
    humanDecision: {
      id: 'hd-host-01',
      version: Number(version.split('#').at(-1) ?? 1),
      task: '01-first',
      title: 'Choose the write scope',
      decide: 'Allow src/outside-scope.ts?',
      whyNow: 'The ticket stopped because the write scope is too narrow.',
      recommendation: 'Widen the write scope and rerun the ticket.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    },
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
    const result = await runtime.sender.publish(needsHumanEvent(workspace, 'needs-human:01-first@needs-decision#2'))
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
    const event = needsHumanEvent(workspace, 'needs-human:01-first@needs-decision#2')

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
    assert.equal(calls[0].title, 'Choose the write scope', 'the written title is the real post title')
    assert.equal(calls[0].mdTag, 'md')
    assert.doesNotMatch(calls[0].markdown, /^## /mu, 'the heading is not repeated in the body')
    const bodyLines = calls[0].markdown.trimEnd().split('\n')
    assert.deepEqual(bodyLines, [
      '**What you need to decide:** Allow src/outside-scope.ts?',
      '**Why this needs you now:** The ticket stopped because the write scope is too narrow.',
      '**My recommendation:** Widen the write scope and rerun the ticket.',
      '**How you can reply:** Reply 1 to widen it / 2 to keep it / 3 to hold.',
    ], 'exactly the four written lines make up the body')
    for (const technical of ['01-first', 'First ticket', 'needs-decision', 'superagent', '.scratch/', '/Users/']) {
      assert.equal(calls[0].markdown.includes(technical), false, `${technical} stays out of the human body`)
    }
    // human-friendly-notifications/03: without a ready card consumer the
    // message stays clean text; it must not advertise buttons or a detail view
    // that cannot be clicked.
    for (const deadButton of [
      '按建议办', '看详情', '我有其他想法', '先放着',
      'Act on the suggestion', 'See details', 'I have another idea', 'Leave it for now',
    ]) {
      assert.equal(calls[0].markdown.includes(deadButton), false, `${deadButton} is not offered without a card`)
    }
    assert.equal(calls[0].markdown.includes('superagent-human-decision-detail'), false)

    const state = await runtime.store.read()
    assert.equal(Object.keys(state.lastSent).length, 1, 'the sent state version is recorded')

    const second = await runtime.sender.publish(event)
    assert.equal(second.results[0].outcome, 'suppressed')
    assert.equal(calls.length, 1, 'the same state version is not sent twice')

    // A new state version is a new event and is delivered.
    const third = await runtime.sender.publish(needsHumanEvent(workspace, 'needs-human:01-first@needs-decision#3'))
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
    const fourth = await runtime.sender.publish(needsHumanEvent(workspace, 'needs-human:01-first@needs-decision#4'))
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
    const event = needsHumanEvent(workspace, 'needs-human:01-first@needs-decision#8')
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

    const event = needsHumanEvent(workspace, 'needs-human:01-first@needs-decision#9')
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
    assert.equal(payload.zh_cn.title, 'Choose the write scope')
    assert.equal(payload.zh_cn.content[0][0].tag, 'md')
    const md = payload.zh_cn.content[0][0].text
    assert.match(md, /^\*\*What you need to decide:\*\* /mu)
    assert.match(md, /^\*\*How you can reply:\*\* /mu)
    assert.doesNotMatch(md, /^## /mu, 'the heading is not repeated in the body')
    assert.equal(md.includes('01-first'), false)

    const saved = JSON.parse(await readFile(notificationFile, 'utf8'))
    assert.equal(Object.values(saved.lastSent)[0], event.stateVersion, 'the delivered version is recorded')
  } finally {
    await secondHost.close()
  }
})

test('a completed message is delivered as the fixed three-line delivery with no model step', async () => {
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
    assert.equal(hostFlagValue(calls[0].argv, '--msg-type'), 'interactive',
      'a delivery uses the default interactive card channel without any callback consumer')
    assert.equal(calls[0].title, expectedPost.title)
    assert.equal(calls[0].title, '登录改造已完成', 'the card header is the Domain Lead-written delivery title')
    assert.equal(calls[0].markdown.trimEnd(), expectedPost.body.trimEnd(),
      'the card body carries the same readable three lines as the text')
    assert.equal(calls[0].markdown.trimEnd().split('\n').join('\n'), [
      '**What was delivered:** 新的登录流程已经上线，旧入口仍然可用。',
      '**The result:** the overall review passed.',
      '**Do you need to do anything:** nothing to do.',
    ].join('\n'), 'exactly three result lines')
    assert.doesNotMatch(calls[0].markdown, /demo|01-first|\.scratch\//u,
      'no internal directory, ticket id or statistic appears')
    const card = calls[0].card
    assert.equal(card.schema, '2.0')
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
    assert.equal(card.header.template, 'green')
    assert.equal(card.body.elements.length, 1, 'a delivery has no technical details panel')
    const serialized = JSON.stringify(card)
    for (const forbidden of ['"tag":"button"', '"tag":"action"', '"behaviors"', 'actionId']) {
      assert.equal(serialized.includes(forbidden), false, `the delivery card never carries ${forbidden}`)
    }
    assert.equal(runtime.warnings.length, 0, 'no callback-not-ready warning for a button-less display card')
    assert.deepEqual((await runtime.store.read()).cardActions, {}, 'no card action record is written')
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

test('a detected orchestrator failure reaches lark-cli urgently as a short human alert for all five kinds', async () => {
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
    const summaries = {
      'launch-failed': 'The assistant could not be launched.',
      'run-start-failed': 'The assistant launched, but this work could not begin.',
      'model-error': 'The assistant hit a model error and could not continue.',
      'report-missing': 'The assistant ended without returning a result, so this work did not finish.',
      'contract-tag-missing': 'A repository for this work has no contract tag yet, so it cannot start automatically.',
    }
    for (const [index, kind] of kinds.entries()) {
      assert.equal(hostFlagValue(calls[index].argv, '--msg-type'), 'interactive',
        `${kind}: the orchestrator failure is a display Card 2.0`)
      assert.equal(calls[index].card.schema, '2.0', kind)
      assert.equal(calls[index].card.header.template, 'red', `${kind}: the failure uses the alert colour`)
      assert.equal(calls[index].title, 'The automated work did not complete')
      assert.equal(calls[index].markdown.includes('demo'), false, 'the short alert names no feature directory')
      assert.match(calls[index].markdown, new RegExp(`^\\*\\*What happened:\\*\\* ${summaries[kind].replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'mu'),
        `${kind}: the failure kind is mapped to one plain sentence`)
      assert.match(calls[index].markdown, /^\*\*Next:\*\* /mu)
      assert.match(calls[index].markdown, /^\*\*Do you need to do anything:\*\* Open "waiting for you"/mu)
      assert.match(calls[index].markdown, /re-authorize or retry the run/u)
      assert.equal(calls[index].markdown.includes(`the orchestrator failed with ${kind}`), false,
        `${kind}: the raw failure message stays out of the card main text`)
      assert.equal(calls[index].markdown.includes(kind), false, `${kind}: no raw kind token reaches the card main text`)
      const panel = calls[index].card.body.elements.find(element => element.tag === 'collapsible_panel')
      assert.ok(panel, `${kind}: raw facts are kept in the technical-details panel`)
      assert.equal(panel.expanded, false, `${kind}: the technical details are collapsed by default`)
      assert.ok(JSON.stringify(panel).includes(kind), `${kind}: the raw failure kind is only technical detail`)
      const serialized = JSON.stringify(calls[index].card)
      for (const forbidden of ['"tag":"button"', '"tag":"action"', '"behaviors"', 'actionId']) {
        assert.equal(serialized.includes(forbidden), false, `${kind}: display card never carries ${forbidden}`)
      }
    }
    assert.equal(runtime.warnings.length, 0, 'the no-consumer default sends display cards without a callback warning')
    assert.deepEqual((await runtime.store.read()).cardActions, {}, 'display cards write no action records')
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
    await runtime.policy.submit(deferredHumanEvent(workspace, 2))
    await runtime.policy.submit(deferredHumanEvent(workspace, 3))

    const early = await runtime.policy.tick({ now: Date.parse(NOW) + 9 * 60_000 })
    assert.equal(early.sent.length, 0)
    assert.equal(calls.length, 0, 'nothing goes out before the ten-minute window expires')

    const due = await runtime.policy.tick({ now: Date.parse(NOW) + 10 * 60_000 })
    assert.equal(due.sent.length, 1, 'one coalesced message covers both events')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].title, 'Recent progress', 'the coalesced heading is the human post title')
    assert.match(calls[0].markdown, /^\*\*Needs your decision or action\*\*$/mu, 'items needing a person come first')
    assert.match(calls[0].markdown, /^### Some items need your attention · requirement `demo`$/mu,
      'the requirement heading is human and the slug stays a secondary identifier')
    assert.match(calls[0].markdown, /^  - `02-draft` · Draft follow-up — draft: awaiting finalisation$/mu)
    assert.match(calls[0].markdown, /^  - overall review findings \(cycle 3\)$/mu)
    assert.match(calls[0].markdown, /^  - \*\*What you need to do:\*\* /mu)
    assert.match(calls[0].markdown, /02-draft/u)
    assert.doesNotMatch(calls[0].markdown, /\[Superagent|event\(s\)|folded|coalescing window|feature demo|has 2 event/u,
      'no raw prefix, counts or scheduling wording survive')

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
        stateVersion: `needs-human:${feature}-ticket@needs-decision#1`,
        tickets: [{
          id: `${feature}-ticket`,
          title: `${feature} ticket`,
          execution: 'needs-decision',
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
    assert.equal(calls[6].title, 'Progress summary')
    assert.match(calls[6].markdown, /^\*\*Needs your decision or action\*\*$/mu)
    assert.match(calls[6].markdown, /^### Some items need your attention · requirement `bucket-6`$/mu)
    assert.match(calls[6].markdown, /^  - `bucket-6-ticket` · bucket-6 ticket — needs-decision: waiting for your decision$/mu)
    assert.match(calls[6].markdown, /^  - \*\*What you need to do:\*\* answer the open question in this chat/mu)
    assert.match(calls[6].markdown, /bucket-6-ticket/u)
    assert.doesNotMatch(calls[6].markdown, /\[Superagent|folded|coalescing window|event\(s\)|feature bucket-6/u,
      'the digest is human copy without scheduling jargon')
    assert.equal((await runtime.store.read()).pending.length, 0)
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('quiet hours hold every kind at night, then send one digest plus the delivery result at 08:00', async () => {
  const { workspace } = await createFeatureWorkspace('policy-quiet-hours')
  const night = Date.parse('2026-12-21T23:30:00+08:00')
  const morning = Date.parse('2026-12-22T08:00:00+08:00')
  const runtime = await createRuntime(workspace, { now: night })
  const calls = runtime.calls
  try {
    await subscribe(runtime, workspace)
    const human = await runtime.policy.submit(needsHumanEvent(workspace, 'needs-human:01-first@needs-decision#5'))
    assert.equal(human.outcome, 'buffered', 'no kind bypasses quiet hours by default')
    assert.equal(calls.length, 0, 'nothing is delivered at night')

    await runtime.policy.submit(completedEvent(workspace, 'completed:review-2'))
    await runtime.policy.submit({
      kind: 'run.orchestrator-failed',
      workspace,
      feature: FEATURE,
      stateVersion: 'orchestrator-failed:model-error:2026-12-21T15:30:00.000Z',
      tickets: [],
      orchestratorFailure: {
        kind: 'model-error',
        message: 'the orchestrator stopped on a model error',
        at: '2026-12-21T15:30:00.000Z',
      },
    })

    const waiting = await runtime.store.read()
    assert.equal(waiting.pending.length, 3, 'a decision, a delivery and a failure all wait')
    assert.ok(waiting.pending.every(entry => entry.reason === 'quiet-hours'))
    assert.ok(waiting.pending.every(entry => entry.dueAt === new Date(morning).toISOString()))

    runtime.clock.now = morning
    const early = await runtime.policy.tick({ now: morning - 60_000 })
    assert.equal(early.sent.length + early.digests.length, 0, 'nothing goes out before 08:00')
    assert.equal(calls.length, 0)

    const tick = await runtime.policy.tick({ now: morning })
    assert.equal(tick.digests.length, 1, 'one digest covers the decision and the failure')
    assert.equal(tick.sent.length, 1, 'the delivery result is its own message')
    assert.equal(calls.length, 2)
    assert.equal(calls[0].title, '登录改造已完成', 'the delivery result carries the written title')
    assert.equal(calls[0].markdown.trimEnd().split('\n').length, 3, 'three result lines')
    assert.equal(hostFlagValue(calls[0].argv, '--msg-type'), 'interactive',
      'the morning delivery leaves as its own display card even though it passed through sendMany')
    assert.equal(calls[0].card.schema, '2.0')
    assert.equal(calls[0].card.header.template, 'green')
    assert.equal(JSON.stringify(calls[0].card).includes('"tag":"button"'), false, 'the delivery card is button-less')
    assert.equal(calls[1].title, 'Progress summary', 'the digest heading is the human post title')
    assert.equal(hostFlagValue(calls[1].argv, '--msg-type'), 'post',
      'the morning digest with the decision and the failure stays a post')
    assert.equal(runtime.warnings.length, 0, 'no callback-not-ready warning for the display card')
    assert.match(calls[1].markdown, /^\*\*Needs your decision or action\*\*$/mu)
    assert.match(calls[1].markdown, /^### Choose the write scope · requirement `demo`$/mu)
    assert.match(calls[1].markdown, /^- \*\*Choose the write scope\*\*$/mu)
    assert.match(calls[1].markdown, /^  - \*\*What you need to decide:\*\* Allow src\/outside-scope\.ts\?$/mu)
    assert.match(calls[1].markdown, /^- \*\*The automated work did not complete\*\*$/mu)
    assert.match(calls[1].markdown, /^  - \*\*What happened:\*\* The assistant hit a model error and could not continue\.$/mu)
    assert.match(calls[1].markdown, /^  - \*\*What you need to do:\*\* Open "waiting for you"/mu)
    assert.doesNotMatch(calls[1].markdown, /\[Superagent|needs a human|orchestrator failed|folded|feature demo|model-error|the orchestrator stopped/u,
      'no raw template prefix, kind, technical reason or scheduling wording')
    assert.equal((await runtime.store.read()).pending.length, 0)
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('the panel notify command and superagent_notify resolve the controller own Feishu p2p binding', async () => {
  const { workspace: rawWorkspace } = await createFeatureWorkspace('notify-wiring')
  const workspace = await realpath(rawWorkspace)
  const controllerSessionId = 'notify-wiring-controller'
  const dlSessionId = 'notify-wiring-domain-lead'
  const botOpenId = 'ou_wiring_bot'
  const chatId = 'oc_wiring_p2p'
  const at = '2026-12-22T00:00:00.000Z'

  // A dedicated Host home with `notify.larkCli.profile` configured and a fake
  // lark-cli that answers the dedicated-bot lookup and the owner p2p list. The
  // first boot seeds the Workbench-owned binding from that p2p: no
  // habo-assistant gateway state, loader entry or gateway tool is involved.
  const home = await mkdtemp(join(host.home, 'notify-wiring-home-'))
  const scriptDir = await mkdtemp(join(home, 'fake-lark-'))
  const scriptPath = join(scriptDir, 'lark-cli.mjs')
  await writeFile(scriptPath, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2)',
    `const botOpenId = ${JSON.stringify(botOpenId)}`,
    `const chatId = ${JSON.stringify(chatId)}`,
    "if (args.includes('/open-apis/bot/v3/info')) {",
    "  process.stdout.write(JSON.stringify({ ok: true, identity: 'bot', data: { open_id: botOpenId } }))",
    "} else if (args.includes('+chat-list')) {",
    "  process.stdout.write(JSON.stringify({ ok: true, identity: 'user', data: { chats: [{ chat_id: chatId, chat_mode: 'p2p', chat_status: 'normal', p2p_target_type: 'bot', p2p_target_id: botOpenId, name: 'Superagent Portfolio Controller' }], has_more: false } }))",
    "} else {",
    "  process.stdout.write(JSON.stringify({ ok: true }))",
    '}',
  ].join('\n') + '\n', 'utf8')
  await chmod(scriptPath, 0o755)

  const dataDir = join(home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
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

  const notifyHost = await openRealHost({
    bundle: true,
    home,
    extraPatch: `- id: superagent-workbench
  config:
    notify:
      larkCli:
        transport: lark-cli
        command: ${JSON.stringify(scriptPath)}
        profile: free-bot
        chatAllowlist:
          - ${chatId}
`,
  })

  let controllerHandle
  let dlHandle
  try {
    assert.equal(
      notifyHost.ctx.tools.get(modules.transport.FEISHU_SEND_TOOL_NAME),
      undefined,
      'this Host has no feishu_send_to_chat gateway tool',
    )
    const seeded = JSON.parse(await readFile(join(dataDir, 'controller-feishu-binding.json'), 'utf8'))
    assert.equal(seeded.status, 'bound')
    assert.equal(seeded.role, 'controller')
    assert.equal(seeded.binding.kind, 'p2p')
    assert.deepEqual(seeded.binding.conversation, { chatId })
    assert.equal(seeded.binding.profile, 'free-bot')
    assert.equal(seeded.binding.botOpenId, botOpenId)
    assert.equal(seeded.binding.source, 'initial')

    controllerHandle = await notifyHost.ctx.agents.create({
      sessionId: controllerSessionId,
      meta: { cwd: home },
      agentOptions: { provider: 'harness-fake', model: 'fake-model' },
    })
    dlHandle = await notifyHost.ctx.agents.create({
      sessionId: dlSessionId,
      meta: { cwd: workspace },
      agentOptions: { provider: 'harness-fake', model: 'fake-model' },
    })

    const before = await callPanel(notifyHost.ctx, controllerHandle.agent, {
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

    const tool = await callTool(notifyHost.ctx, dlHandle.agent, 'superagent_notify', {
      action: 'on',
      feature: FEATURE,
      by: 'human',
    })
    assert.equal(tool.isError, false, tool.text)
    assert.match(tool.text, /Notifications are on/)
    const wire = tool.result.value
    assert.equal(wire.subscription.chatId, chatId)
    assert.equal(wire.subscription.by, 'human')

    const status = await callPanel(notifyHost.ctx, dlHandle.agent, {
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

    const off = await callPanel(notifyHost.ctx, dlHandle.agent, {
      action: 'notify-off',
      workspace,
      feature: FEATURE,
    })
    assert.equal(off.ok, true, off.text)
    assert.equal(off.value.removed.length, 1)
    assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'notifications.json'), 'utf8')).subscriptions, [])

    const on = await callPanel(notifyHost.ctx, dlHandle.agent, {
      action: 'notify-on',
      workspace,
      feature: FEATURE,
    })
    assert.equal(on.ok, true, on.text)
    assert.equal(on.value.subscription.chatId, chatId)
    assert.equal(on.value.subscription.by, 'human')

    // The panel-only workspace master switch resolves and stores the same
    // controller own p2p target; notify-status reports it together with each
    // default-on feature switch and the effective AND value.
    const workspaceOn = await callPanel(notifyHost.ctx, controllerHandle.agent, {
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
    const switched = await callPanel(notifyHost.ctx, dlHandle.agent, {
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

    const workspaceOff = await callPanel(notifyHost.ctx, controllerHandle.agent, {
      action: 'notify-workspace',
      workspace,
      enabled: false,
    })
    assert.equal(workspaceOff.ok, true, workspaceOff.text)
    assert.equal(workspaceOff.value.workspaceSwitch, false)
    const switchedOff = await callPanel(notifyHost.ctx, dlHandle.agent, {
      action: 'notify-status',
      workspace,
    })
    assert.equal(switchedOff.value.workspaceSwitch, false)
    assert.deepEqual(switchedOff.value.featureSwitches, [
      { feature: FEATURE, enabled: true, effective: false },
    ])
  } finally {
    await dlHandle?.dispose()
    await controllerHandle?.dispose()
    await notifyHost.close()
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
  await writeFile(join(dataDir, 'delivery-summaries.json'), JSON.stringify({
    version: 1,
    summaries: {
      [key]: {
        workspace,
        feature: FEATURE,
        title: '登录改造已完成',
        summary: '新的登录流程已经上线，旧入口仍然可用。',
        by: 'observer-main',
        createdAt: '2026-12-22T00:02:00.000Z',
        updatedAt: '2026-12-22T00:02:00.000Z',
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
  assert.deepEqual(observation.deliverySummary, {
    title: '登录改造已完成',
    summary: '新的登录流程已经上线，旧入口仍然可用。',
  }, 'the observer reads the Domain Lead-written delivery text')
  const detected = modules.events.detectNotificationEvents(observation)
  assert.deepEqual(detected.map(event => event.kind), ['run.completed'])
  assert.deepEqual(detected[0].tickets, [], 'the delivery event names no ticket')

  const observed = await observer.observe(workspace, FEATURE)
  assert.deepEqual(observed.events.map(event => event.kind), ['run.completed'])
  assert.equal(observed.results.length, 1)
  assert.deepEqual(observed.events[0].tickets, [], 'the delivery event names no ticket')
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
  await writeFile(join(dataDir, 'delivery-summaries.json'), JSON.stringify({
    version: 1,
    summaries: {
      [key]: {
        workspace,
        feature: FEATURE,
        title: '登录改造已完成',
        summary: '新的登录流程已经上线，旧入口仍然可用。',
        by: 'observer-seed-main',
        createdAt: at,
        updatedAt: at,
      },
    },
  }), 'utf8')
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

  // This case asserts immediate reconcile submission; keep the wall clock's
  // quiet hours from buffering the delivery (quiet hours have their own tests).
  await writeFile(join(dataDir, 'notification-quiet-hours.json'),
    JSON.stringify({ enabled: false, start: '22:00', end: '08:00' }), 'utf8')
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
    // The delivery is submitted at once; this Host has no lark-cli, so its
    // fail-closed transport records a failed send instead of buffering.
    assert.equal(changed.results[0].outcome === 'buffered', false,
      'the new delivery never waits for the coalescing window')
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
  await writeFile(join(dataDir, 'delivery-summaries.json'), JSON.stringify({
    version: 1,
    summaries: {
      [key]: {
        workspace,
        feature: FEATURE,
        title: '登录改造已完成',
        summary: '新的登录流程已经上线，旧入口仍然可用。',
        by: 'observer-main',
        createdAt: '2026-12-22T00:02:00.000Z',
        updatedAt: '2026-12-22T00:02:00.000Z',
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

test('review findings produce one run.lifecycle findings interrupt and draft tickets produce no human decision notification on the real Host', async () => {
  const { workspace, events } = await findingsWorkspace('findings-silent')
  assert.equal(events.length, 1,
    'the new overall-review findings cycle is the one interrupt; the unfinalised draft adds none')
  const [findings] = events
  assert.equal(findings.kind, 'run.lifecycle')
  assert.deepEqual(findings.lifecycle, { phase: 'findings', cycle: 3 },
    'the findings interrupt is the fifth run.lifecycle phase, anchored to review cycle 3')
  assert.equal(findings.stateVersion, 'run-lifecycle:review:findings:cycle-3')
  assert.equal(findings.itemKey, findings.stateVersion)
  assert.deepEqual(findings.tickets, [],
    'the unfinalised draft is Domain-Lead-owned and produces no human decision notification')

  const observer = host.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
  const observed = await observer.observe(workspace, FEATURE)
  assert.deepEqual(observed.events, events,
    'the observer exposes the same single findings event with the same stable version')
  assert.equal(observed.results.length, 1)
  assert.deepEqual(observed.results[0].event, findings)
  assert.equal(observed.results[0].outcome, 'suppressed',
    'nobody is subscribed to this feature, so the interrupt is not delivered here')
})

test('a blocked ticket and draft churn produce no human notification on the real Host', async () => {
  const { workspace } = await createFeatureWorkspace('blocked-draft-silent')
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
  assert.deepEqual(observation.tickets.map(ticket => ticket.execution), ['blocked', 'draft'])
  assert.deepEqual(modules.events.detectNotificationEvents(observation), [],
    'a blocked ticket plus a draft is not a human decision')

  // A new execution entry and a changed draft set still stay silent.
  await writeFile(
    join(issues, '01-first.md'),
    blockedBody
      + '\n### Execution 2\n\n'
      + '- **Status:** blocked\n'
      + '- **Worker:** worker-1\n'
      + '- **Reference:** integration-conflict:demo/01\n'
      + '- **Summary:** the conflict is still unresolved in src/a.ts\n',
    'utf8',
  )
  await writeFile(
    join(issues, '03-draft.md'),
    ticketBody('03', 'another draft').replace('**Execution:** pending', '**Execution:** draft'),
    'utf8',
  )
  const changed = await observer.buildObservation(workspace, FEATURE)
  assert.deepEqual(modules.events.detectNotificationEvents(changed), [])

  const observed = await observer.observe(workspace, FEATURE)
  assert.deepEqual(observed.events, [])
  assert.deepEqual(observed.results, [])
})

test('a needs-decision ticket alone is silent; an escalated four-line request is one delivered message', async () => {
  const { workspace } = await createFeatureWorkspace('needs-decision-night')
  const issues = join(workspace, '.scratch', FEATURE, 'issues')
  await writeFile(
    join(issues, '01-first.md'),
    ticketBody('01', 'first ticket')
      .replace('**Execution:** pending', '**Execution:** needs-decision')
      + '\n## Executions\n\n<!-- Execution reports append below this line. -->\n\n'
      + '### Execution 1\n\n'
      + '- **Status:** needs-decision\n'
      + '- **Worker:** worker-1\n'
      + '- **Summary:** the change needs src/outside-scope.ts\n'
      + '- **Needs:** answer\n',
    'utf8',
  )

  const observer = host.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
  const ticketOnly = await observer.buildObservation(workspace, FEATURE)
  assert.deepEqual(modules.events.detectNotificationEvents(ticketOnly), [],
    'a Worker needs-decision report is the Domain Lead question, not a human message')

  // The Domain Lead cannot answer it and escalates through the new entry.
  const decisionStore = new modules.decisions.HumanDecisionStore()
  await decisionStore.run(state => modules.decisions.upsertHumanDecision(state, {
    workspace,
    feature: FEATURE,
    task: 'demo/01',
    title: 'Choose the write scope',
    decide: 'Allow src/outside-scope.ts?',
    whyNow: 'The ticket stopped because the write scope is too narrow.',
    recommendation: 'Widen the write scope and rerun the ticket.',
    howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    source: { kind: 'needs-decision', task: 'demo/01' },
    details: { execution: 'needs-decision', summary: 'the change needs src/outside-scope.ts' },
  }))

  const events = modules.events.detectNotificationEvents(
    await observer.buildObservation(workspace, FEATURE),
  )
  assert.deepEqual(events.map(event => event.kind), ['run.needs-human'])
  assert.equal(events[0].deferred, undefined, 'an escalated request keeps the immediate path')
  assert.equal(events[0].tickets.length, 0, 'no ticket fact travels with the message')

  // Noon in the quiet-hours time zone: daytime, so the request is sent at once.
  const daytime = Date.parse('2026-12-22T12:00:00+08:00')
  const runtime = await createRuntime(workspace, { now: daytime })
  const calls = runtime.calls
  try {
    await subscribe(runtime, workspace)
    const submitted = await runtime.policy.submit(events[0])
    assert.equal(submitted.outcome, 'sent', 'a daytime decision request is sent at once')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].title, 'Choose the write scope')
    assert.deepEqual(calls[0].markdown.trimEnd().split('\n'), [
      '**What you need to decide:** Allow src/outside-scope.ts?',
      '**Why this needs you now:** The ticket stopped because the write scope is too narrow.',
      '**My recommendation:** Widen the write scope and rerun the ticket.',
      '**How you can reply:** Reply 1 to widen it / 2 to keep it / 3 to hold.',
    ], 'the delivered body is exactly the written title plus four lines')
    for (const technical of ['demo/01', 'worker-1', 'the change needs src/outside-scope.ts']) {
      assert.equal(calls[0].markdown.includes(technical), false, `${technical} stays out of the body`)
    }
    assert.equal((await runtime.store.read()).pending.length, 0)

    const replay = await runtime.policy.submit(events[0])
    assert.equal(replay.outcome, 'suppressed')
    assert.equal(calls.length, 1, 'the same request version is not re-sent')
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

test('a conversation question is one four-line message without any needs-decision ticket, day or night', async () => {
  const { workspace, ticketPath, ticket } = await createFeatureWorkspace('conversation-decision')
  const observer = host.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
  const decisionStore = new modules.decisions.HumanDecisionStore()
  const text = {
    title: 'Open a separate repair ticket?',
    decide: 'Should this acceptance fix become its own repair ticket?',
    whyNow: 'The repair would touch the integration script, outside this feature.',
    recommendation: 'Open one repair ticket and keep this feature closed.',
    howToReply: 'Reply 1 to open it / 2 to skip it / 3 to hold.',
    detail: 'The repair touches the integration script.',
  }
  await decisionStore.run(state => modules.decisions.upsertHumanDecision(state, {
    workspace,
    feature: FEATURE,
    topic: 'open-repair-ticket',
    ...text,
    source: { kind: 'conversation', topic: 'open-repair-ticket' },
    details: { note: text.detail },
  }))

  const events = modules.events.detectNotificationEvents(
    await observer.buildObservation(workspace, FEATURE),
  )
  assert.equal(events.length, 1, 'the explicit conversation question is the only event')
  assert.equal(events[0].humanDecision.sourceKind, 'conversation')
  assert.equal(events[0].humanDecision.task, undefined)
  assert.deepEqual(events[0].tickets, [], 'no ticket fact travels with the question')

  // Daytime: one message at once, exactly the written title plus four lines.
  const daytime = Date.parse('2026-12-22T12:00:00+08:00')
  const runtime = await createRuntime(workspace, { now: daytime })
  const calls = runtime.calls
  try {
    await subscribe(runtime, workspace)
    const submitted = await runtime.policy.submit(events[0])
    assert.equal(submitted.outcome, 'sent')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].title, text.title)
    assert.deepEqual(calls[0].markdown.trimEnd().split('\n'), [
      `**What you need to decide:** ${text.decide}`,
      `**Why this needs you now:** ${text.whyNow}`,
      `**My recommendation:** ${text.recommendation}`,
      `**How you can reply:** ${text.howToReply}`,
    ], 'a conversation question uses the same title plus four lines as an escalation')
    for (const technical of [
      'open-repair-ticket', FEATURE, '01-first', '.scratch/', '/Users/',
      text.detail, 'conversation', 'superagent',
    ]) {
      assert.equal(calls[0].markdown.includes(technical), false, `${technical} stays out of the body`)
    }
    const replay = await runtime.policy.submit(events[0])
    assert.equal(replay.outcome, 'suppressed')
    assert.equal(calls.length, 1, 'the same request version is not sent twice')
    assert.equal(await readFile(ticketPath, 'utf8'), ticket, 'no ticket file was changed')
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }

  // Night: the same question obeys quiet hours and reaches the morning digest.
  const night = Date.parse('2026-12-21T23:30:00+08:00')
  const morning = Date.parse('2026-12-22T08:00:00+08:00')
  const nightRuntime = await createRuntime(workspace, { now: night })
  try {
    await subscribe(nightRuntime, workspace)
    const held = await nightRuntime.policy.submit(events[0])
    assert.equal(held.outcome, 'buffered', 'a conversation question takes the quiet-hours pending path')
    assert.equal(nightRuntime.calls.length, 0, 'nothing is delivered at night')
    nightRuntime.clock.now = morning
    const tick = await nightRuntime.policy.tick({ now: morning })
    assert.equal(tick.digests.length, 1, 'the morning digest carries the conversation question')
    assert.equal(nightRuntime.calls.length, 1)
    assert.ok(nightRuntime.calls[0].markdown.includes(text.title), 'the digest keeps the written title')
    assert.ok(nightRuntime.calls[0].markdown.includes(text.decide), 'the digest keeps the four lines')
    assert.equal(nightRuntime.calls[0].markdown.includes('open-repair-ticket'), false,
      'the digest stays free of the internal topic handle')
  } finally {
    await rm(nightRuntime.root, { recursive: true, force: true })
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

test('an open major repair request with the written lines is one delivered message; settling it stops it', async () => {
  const { workspace } = await createFeatureWorkspace('repair-notify')
  const ledger = new modules.repairs.RepairRequestStore()
  const created = await ledger.run(state => modules.repairs.requestRepair(state, {
    workspace,
    feature: FEATURE,
    task: `${FEATURE}/01`,
    kind: 'authorization',
    risk: 'major',
    phenomenon: 'The requested change moves an authorization boundary (src/private/scope.ts).',
    evidence: `.scratch/${FEATURE}/issues/01-first.md line 12: TypeError: undefined is not a function`,
    suggestion: 'Ask the human before changing the boundary; see superagent_task.',
    human: {
      title: 'Allow the extra write scope',
      decide: 'May this repair touch code outside the ticket write scope?',
      whyNow: 'Without it the rerun is refused again.',
      recommendation: 'Widen this one scope, then let the Domain Lead close it.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    },
    actor: { role: 'portfolio-controller', sessionId: 'controller-session' },
  }))
  assert.equal(created.request.human.version, 1)

  const observer = host.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
  const observation = await observer.buildObservation(workspace, FEATURE)
  assert.deepEqual(observation.majorRepairRequests?.map(entry => entry.id), [created.request.id])
  const events = modules.events.detectNotificationEvents(observation)
  const repairEvent = events.find(event => event.majorRepair !== undefined)
  assert.ok(repairEvent, 'an open major repair request with written text is one needs-human event')
  assert.equal(repairEvent.tickets.length, 0, 'no ticket fact travels with the message')
  assert.equal(repairEvent.stateVersion, `needs-human:repair:${created.request.id}@v1`)

  // Noon in the quiet-hours time zone: daytime, so the request is sent at once.
  const daytime = Date.parse('2026-12-22T12:00:00+08:00')
  const runtime = await createRuntime(workspace, { now: daytime })
  const calls = runtime.calls
  try {
    await subscribe(runtime, workspace)
    const submitted = await runtime.policy.submit(repairEvent)
    assert.equal(submitted.outcome, 'sent', 'a daytime repair request is sent at once')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].title, 'Allow the extra write scope')
    assert.deepEqual(calls[0].markdown.trimEnd().split('\n'), [
      '**What you need to decide:** May this repair touch code outside the ticket write scope?',
      '**Why this needs you now:** Without it the rerun is refused again.',
      '**My recommendation:** Widen this one scope, then let the Domain Lead close it.',
      '**How you can reply:** Reply 1 to widen it / 2 to keep it / 3 to hold.',
    ], 'the delivered body is exactly the written title plus four lines')
    for (const technical of [
      created.request.id,
      `${FEATURE}/01`,
      'controller-session',
      'src/private/scope.ts',
      'TypeError',
      'superagent_task',
    ]) {
      assert.equal(calls[0].markdown.includes(technical), false, `${technical} stays out of the body`)
    }
    assert.equal((await runtime.store.read()).pending.length, 0)

    const replay = await runtime.policy.submit(repairEvent)
    assert.equal(replay.outcome, 'suppressed')
    assert.equal(calls.length, 1, 'the same request version is not re-sent')
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }

  // Settling the request removes the source: no new event, no new message.
  await ledger.run(state => modules.repairs.settleRepairRequest(state, {
    id: created.request.id,
    status: 'accepted',
    actor: { role: 'workspace-planning', sessionId: 'repair-notify-planning' },
    workspaceMainSessionId: 'repair-notify-planning',
    resolution: 'Approved after the written request.',
  }))
  const settled = await observer.buildObservation(workspace, FEATURE)
  assert.equal(settled.majorRepairRequests, undefined, 'a settled request is not open')
  assert.equal(
    modules.events.detectNotificationEvents(settled).some(event => event.majorRepair !== undefined),
    false,
    'a settled request produces no event',
  )
})

/**
 * The system-written authorization request event
 * (human-friendly-notifications/05 as clarified by authorization-card-clarity/01):
 * the second human-decision source. Its body is the contextual title plus four
 * lines generated from the feature and the ready ticket titles, and its buttons
 * only ever reply — sending it must not create or change any authorization
 * record.
 */
function authorizationEvent(workspace, version) {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: version,
    itemKey: 'decision:hd-host-auth',
    tickets: [],
    humanDecision: {
      id: 'hd-host-auth',
      version: Number(version.split('@v').at(-1) ?? 1),
      source: 'authorization',
      task: 'authorization',
      title: '「修复登录超时」需要运行，是否授权？',
      decide: '需求「demo」有 2 项就绪工作，需要你授权这一次运行：「修复登录超时」、「补齐回归测试」。现在授权吗？',
      whyNow: '需求「demo」还没有运行授权，所以我不能开始。',
      recommendation: '我的建议：授权这一次运行，让列出的就绪工作开始。',
      howToReply: '点「按建议办」= 授权这一次运行，并开始列出的就绪工作；点「我有其他想法」= 暂不授权，等你在对话里说明想怎么调整；点「先放着」= 暂不运行，保持现状；拿不准就先点「看详情」看完整清单。',
    },
  }
}

test('a real lark-cli sends the contextual authorization four lines once and never grants anything', async () => {
  const { workspace, ticketPath, ticket } = await createFeatureWorkspace('authorization-request')
  const runtime = await createRuntime(workspace)
  const calls = runtime.calls
  try {
    await subscribe(runtime, workspace)
    const event = authorizationEvent(workspace, 'needs-human:hd-host-auth@v1')

    const first = await runtime.sender.publish(event)
    assert.deepEqual(first.results.map(entry => entry.outcome), ['sent'])
    assert.equal(calls.length, 1, 'the fake lark-cli delivered exactly one message')
    assert.equal(hostFlagValue(calls[0].argv, '--msg-type'), 'post')
    assert.equal(calls[0].title, '「修复登录超时」需要运行，是否授权？', 'the system-written title is the post title and names the first work')
    // This runtime renders in English, so the labels are English; the record's
    // own four lines are shown verbatim (a real Host writes them in its own
    // language, so text and labels always match).
    assert.deepEqual(calls[0].markdown.trimEnd().split('\n'), [
      '**What you need to decide:** 需求「demo」有 2 项就绪工作，需要你授权这一次运行：「修复登录超时」、「补齐回归测试」。现在授权吗？',
      '**Why this needs you now:** 需求「demo」还没有运行授权，所以我不能开始。',
      '**My recommendation:** 我的建议：授权这一次运行，让列出的就绪工作开始。',
      '**How you can reply:** 点「按建议办」= 授权这一次运行，并开始列出的就绪工作；点「我有其他想法」= 暂不授权，等你在对话里说明想怎么调整；点「先放着」= 暂不运行，保持现状；拿不准就先点「看详情」看完整清单。',
    ], 'exactly the system-written four lines make up the body')
    // The card names the feature and both ready ticket titles by design; ticket
    // ids, paths, Worker and tool names still stay off it.
    for (const visible of [FEATURE, '修复登录超时', '补齐回归测试', '2 项就绪工作']) {
      assert.equal(calls[0].markdown.includes(visible), true, `${visible} is visible in the human body`)
    }
    for (const technical of ['01-first', '02-second', 'demo/01', '.scratch/', '/Users/', 'superagent', 'worker', 'feishu', 'lark']) {
      assert.equal(calls[0].markdown.includes(technical), false, `${technical} stays out of the human body`)
      assert.equal(String(calls[0].title).includes(technical), false, `${technical} stays out of the title`)
    }

    // Sending the notification never authorizes anything: no authority, batch
    // or grant record is created and the ticket file is byte-identical.
    for (const file of ['portfolio-run-authority.json', 'batches.json', 'run-grants.json']) {
      await assert.rejects(
        () => readFile(join(host.home, 'data', 'dsh-superagent-workbench', file), 'utf8'),
        (error) => error?.code === 'ENOENT',
        `${file} must not appear from a notification send`,
      )
    }
    assert.equal(await readFile(ticketPath, 'utf8'), ticket, 'the ticket file is untouched')

    // The same request and version is never sent twice; a rewritten version is
    // exactly one more message.
    assert.deepEqual((await runtime.sender.publish(event)).results.map(entry => entry.outcome), ['suppressed'])
    assert.equal(calls.length, 1)
    assert.deepEqual(
      (await runtime.sender.publish(authorizationEvent(workspace, 'needs-human:hd-host-auth@v2')))
        .results.map(entry => entry.outcome),
      ['sent'],
    )
    assert.equal(calls.length, 2)
    assert.deepEqual(
      (await runtime.sender.publish(authorizationEvent(workspace, 'needs-human:hd-host-auth@v2')))
        .results.map(entry => entry.outcome),
      ['suppressed'],
    )
    assert.equal(calls.length, 2, 'a new version is sent once, never repeatedly')
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------------- *
 * run-notify-followups/01: writing the delivery summary re-observes the
 * feature, so the existing delivery policy sees the newly written facts.
 * ------------------------------------------------------------------------- */

/** The overall-review record of one completed feature (review cycle N). */
function passedReviewRecord(workspace, cycle) {
  return {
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
  }
}

/**
 * A real Host home holding one completed, overall-review-passed feature that
 * has no delivery summary yet, and a notification state that has never
 * recorded the feature's run.completed. Booting a Host from it must not make a
 * delivery appear: the historical gap is exactly what the first summary write
 * is supposed to close once.
 */
async function seedSummaryTriggerHome(label) {
  const home = await mkdtemp(join(host.home, `${label}-`))
  const rawWorkspace = join(home, 'workspace')
  const issues = join(rawWorkspace, '.scratch', FEATURE, 'issues')
  await mkdir(issues, { recursive: true })
  await writeFile(join(issues, '01-first.md'), ticketBody('01', 'first ticket')
    .replace('**Execution:** pending', '**Execution:** done'), 'utf8')
  const workspace = await realpath(rawWorkspace)
  const dataDir = join(home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  const key = `${workspace}\u0000${FEATURE}`
  const at = '2026-12-22T00:00:00.000Z'
  const sessionId = `${label}-lead`
  await writeFile(join(dataDir, 'workspaces.json'), JSON.stringify({
    version: 1,
    workspaces: {
      [workspace]: {
        root: workspace,
        title: 'delivery trigger workbench',
        initEligible: false,
        origin: 'imported',
        planningSessionId: sessionId,
        createdAt: at,
        updatedAt: at,
      },
    },
  }), 'utf8')
  await writeFile(join(dataDir, 'runs.json'), JSON.stringify({
    version: 1,
    sessions: {},
    leases: {},
    runs: {
      [key]: {
        workspace,
        feature: FEATURE,
        planningSessionId: sessionId,
        status: 'completed',
        startedAt: at,
        updatedAt: '2026-12-22T00:01:00.000Z',
        maxConcurrent: 1,
        tasks: {},
      },
    },
  }), 'utf8')
  await writeFile(join(dataDir, 'reviews.json'), JSON.stringify({
    version: 1,
    reviews: { [key]: passedReviewRecord(workspace, 1) },
  }), 'utf8')
  await writeFile(join(dataDir, 'notifications.json'), JSON.stringify({
    version: 1,
    subscriptions: [{ chatId: CHAT, workspace, feature: FEATURE, by: 'human', at }],
    workspaceSwitches: [{ workspace, enabled: true, chatId: CHAT }],
    featureSwitches: [],
    lastSent: {},
    bucket: {},
    pending: [],
  }), 'utf8')
  return {
    home,
    workspace,
    dataDir,
    key,
    sessionId,
    async writeReviewCycle(cycle) {
      await writeFile(join(dataDir, 'reviews.json'), JSON.stringify({
        version: 1,
        reviews: { [key]: passedReviewRecord(workspace, cycle) },
      }), 'utf8')
    },
  }
}

/** A fake lark-cli executable driven through the real Host's ctx.subprocess. */
async function installFakeLarkCli(label) {
  const scriptDir = await mkdtemp(join(host.home, `${label}-lark-`))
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
    "if (args.includes('+threads-messages-list')) { process.stdout.write(JSON.stringify({ items: [{ message_id: 'om_summary_latest' }] })); process.exit(0) }",
    "process.stdout.write(JSON.stringify({ ok: true }))",
  ].join('\n') + '\n', 'utf8')
  await chmod(scriptPath, 0o755)
  return { scriptPath, logPath }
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

async function waitForLarkInvocations(logPath, count, label) {
  const deadline = Date.now() + 8000
  for (;;) {
    const invocations = await readLarkInvocationLog(logPath)
    if (invocations.length === count) return invocations
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}: saw ${invocations.length} lark-cli invocation(s)`)
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/**
 * Only the `run.completed` delivery records of `lastSent`. Since
 * feishu-human-loop/01 the same state file also records pure-progress
 * `run.lifecycle` milestones (for example the completed milestone of a
 * historical run seeded on boot), which are not deliveries.
 */
function runCompletedLastSent(lastSent) {
  return Object.fromEntries(Object.entries(lastSent).filter(([key]) => {
    const parsed = JSON.parse(key)
    return Array.isArray(parsed) && parsed[3] === 'run.completed'
  }))
}

/** Only the pending `run.completed` delivery items, never lifecycle progress. */
function pendingRunCompleted(pending) {
  return (pending ?? []).filter(entry => entry.eventKind === 'run.completed')
}

/** Main markdown of a Card 2.0 payload (top-level elements only, never collapsed technical details). */
function cardMainMarkdown(card) {
  const elements = Array.isArray(card?.body?.elements) ? card.body.elements : []
  return elements
    .filter(element => element.tag === 'markdown')
    .map(element => element.content ?? '')
    .join('\n')
}

/** The human-visible body text of one lark-cli invocation, post or Card 2.0. */
function invocationMessageBody(invocation) {
  const payload = JSON.parse(invocation.stdin)
  return payload?.schema === '2.0'
    ? cardMainMarkdown(payload)
    : payload?.zh_cn?.content?.[0]?.[0]?.text
}

/**
 * lark-cli invocations that sent a `run.completed` delivery message. Progress
 * posts, summaries and digests now also carry human titles, so deliveries are
 * identified by their fixed written-delivery line instead of a title prefix.
 * Deliveries are display cards on the default transport, so both the card JSON
 * and the readable post fallback are recognised.
 */
function deliveryInvocations(invocations) {
  return invocations.filter(invocation => {
    if (!invocation.args.includes('--content')) return false
    let body
    try {
      body = invocationMessageBody(invocation)
    } catch {
      return false
    }
    return typeof body === 'string'
      && (body.includes('**What was delivered:**') || body.includes('**交付了什么：**'))
  })
}

async function readDeliveryInvocations(logPath) {
  return deliveryInvocations(await readLarkInvocationLog(logPath))
}

async function waitForDeliveryInvocations(logPath, count, label) {
  const deadline = Date.now() + 8000
  for (;;) {
    const invocations = await readDeliveryInvocations(logPath)
    if (invocations.length === count) return invocations
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}: saw ${invocations.length} run.completed delivery message(s)`)
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

const DELIVERY_TITLE = '登录改造已完成'
const DELIVERY_SUMMARY = '新的登录流程已经上线，旧入口仍然可用。'

test('writing the delivery summary closes a historical run.completed gap once; a repeated write does not resend', async () => {
  const seeded = await seedSummaryTriggerHome('summary-trigger')
  const fakeLark = await installFakeLarkCli('summary-trigger')
  const secondHost = await openRealHost({
    bundle: true,
    home: seeded.home,
    extraPatch: `- id: superagent-workbench
  config:
    notify:
      quietHours:
        enabled: false
      larkCli:
        transport: lark-cli
        command: ${JSON.stringify(fakeLark.scriptPath)}
        profile: ''
        chatAllowlist:
          - ${CHAT}
`,
  })
  const observer = secondHost.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
  const observed = []
  const rawObserve = observer.observe
  observer.observe = function (workspace, feature) {
    const result = rawObserve.call(this, workspace, feature)
    observed.push(result)
    return result
  }
  let dlHandle
  try {
    const gap = JSON.parse(await readFile(join(seeded.dataDir, 'notifications.json'), 'utf8'))
    assert.deepEqual(runCompletedLastSent(gap.lastSent), {},
      'the historical feature has no run.completed delivery record')
    assert.equal(pendingRunCompleted(gap.pending).length, 0,
      'no run.completed delivery is pending before the summary is written')
    assert.deepEqual(await readDeliveryInvocations(fakeLark.logPath), [],
      'booting a Host from the gap sends no run.completed delivery message')

    dlHandle = await secondHost.ctx.agents.create({
      sessionId: seeded.sessionId,
      meta: { cwd: seeded.workspace },
      agentOptions: { provider: 'harness-fake', model: 'fake-model' },
    })
    const write = async (title, summary) => {
      const result = await callTool(secondHost.ctx, dlHandle.agent, 'superagent_workspace', {
        action: 'set-delivery-summary',
        feature: FEATURE,
        title,
        summary,
      })
      assert.equal(result.isError, false, result.text)
      return result
    }

    await write(DELIVERY_TITLE, DELIVERY_SUMMARY)
    await waitFor(() => observed.length === 1, 'the summary write to observe the feature')
    const first = await observed[0]
    assert.deepEqual(first.events.map(event => event.kind), ['run.completed'],
      'writing the summary makes the completed feature detectable')
    assert.equal(first.events[0].stateVersion, 'completed:review-1')
    assert.deepEqual(first.results.map(result => result.outcome), ['sent'],
      'the existing policy sends the first delivery')

    const firstInvocations = await waitForDeliveryInvocations(fakeLark.logPath, 1, 'the one delivery message')
    assert.equal(firstInvocations[0].args.includes('+messages-send'), true)
    assert.equal(hostFlagValue(firstInvocations[0].args, '--msg-type'), 'interactive',
      'the real default Host sends a delivery as a display card without any callback consumer')
    const firstCard = JSON.parse(firstInvocations[0].stdin)
    assert.equal(firstCard.schema, '2.0')
    assert.deepEqual(firstCard.config, { update_multi: true, width_mode: 'default' })
    assert.equal(firstCard.header.template, 'green')
    assert.equal(firstCard.header.title.content, DELIVERY_TITLE)
    const firstCardText = cardMainMarkdown(firstCard)
    assert.deepEqual(firstCardText.trimEnd().split('\n'), [
      `**What was delivered:** ${DELIVERY_SUMMARY}`,
      '**The result:** the overall review passed.',
      '**Do you need to do anything:** nothing to do.',
    ], 'the written summary plus the two fixed lines: exactly three result lines')
    assert.doesNotMatch(firstCardText, /demo|01-first|\.scratch\//u)
    assert.equal(firstCard.body.elements.length, 1, 'a delivery card carries no technical details panel')
    for (const forbidden of ['"tag":"button"', '"tag":"action"', '"behaviors"', 'actionId']) {
      assert.equal(JSON.stringify(firstCard).includes(forbidden), false, `the delivery card never carries ${forbidden}`)
    }
    assert.deepEqual(
      JSON.parse(await readFile(join(seeded.dataDir, 'notifications.json'), 'utf8')).cardActions,
      {},
      'a display card records no clickable action mapping',
    )
    const afterFirst = JSON.parse(await readFile(join(seeded.dataDir, 'notifications.json'), 'utf8'))
    assert.deepEqual(runCompletedLastSent(afterFirst.lastSent), {
      [JSON.stringify([CHAT, seeded.workspace, FEATURE, 'run.completed'])]: 'completed:review-1',
    }, 'the delivered state version is deduped by (chat, workspace, feature, kind)')

    // The very same summary again: the write re-observes, but stateVersion is
    // unchanged, so the existing lastSent dedupe suppresses the second send.
    await write(DELIVERY_TITLE, DELIVERY_SUMMARY)
    await waitFor(() => observed.length === 2, 'the repeated summary write to observe once')
    const repeated = await observed[1]
    assert.deepEqual(repeated.events.map(event => event.kind), ['run.completed'])
    assert.deepEqual(repeated.results.map(result => result.outcome), ['suppressed'],
      'the same summary does not produce a second message')
    assert.equal((await readDeliveryInvocations(fakeLark.logPath)).length, 1)

    // A new summary still carries the same review-cycle stateVersion: existing
    // dedupe keeps it at most one message per version.
    await write('登录改造与回滚都已完成', '登录改造上线，旧入口仍可用，回滚路径也验证通过。')
    await waitFor(() => observed.length === 3, 'the changed summary to observe once')
    const changedSummary = await observed[2]
    assert.equal(changedSummary.events[0].stateVersion, 'completed:review-1')
    assert.deepEqual(changedSummary.results.map(result => result.outcome), ['suppressed'],
      'a new summary within the same review cycle does not bypass the state-version dedupe')
    assert.equal((await readDeliveryInvocations(fakeLark.logPath)).length, 1)

    // A newer overall review (cycle 2) is a new stateVersion: the next summary
    // write sends that new version exactly once.
    await seeded.writeReviewCycle(2)
    await write('登录改造与回滚都已完成', '登录改造上线，旧入口仍可用，回滚路径也验证通过。')
    await waitFor(() => observed.length === 4, 'the next review-cycle summary write to observe once')
    const nextCycle = await observed[3]
    assert.equal(nextCycle.events[0].stateVersion, 'completed:review-2')
    assert.deepEqual(nextCycle.results.map(result => result.outcome), ['sent'])
    const twoInvocations = await waitForDeliveryInvocations(fakeLark.logPath, 2, 'the new review-cycle delivery')
    assert.equal(hostFlagValue(twoInvocations[1].args, '--msg-type'), 'interactive')
    const secondCard = JSON.parse(twoInvocations[1].stdin)
    assert.equal(secondCard.schema, '2.0')
    assert.equal(secondCard.header.title.content, '登录改造与回滚都已完成')
    assert.equal(cardMainMarkdown(secondCard).trimEnd().split('\n').length, 3)

    await write('登录改造与回滚都已完成', '登录改造上线，旧入口仍可用，回滚路径也验证通过。')
    await waitFor(() => observed.length === 5, 'the repeated new-cycle summary write to observe once')
    assert.deepEqual((await observed[4]).results.map(result => result.outcome), ['suppressed'])
    assert.equal((await readDeliveryInvocations(fakeLark.logPath)).length, 2,
      'a repeated write of the new-cycle summary does not resend either')
  } finally {
    observer.observe = rawObserve
    await dlHandle?.dispose()
    await secondHost.close()
  }
})

test('a delivery summary written inside quiet hours waits for the morning digest tick', async () => {
  const seeded = await seedSummaryTriggerHome('summary-quiet')
  const fakeLark = await installFakeLarkCli('summary-quiet')
  const quiet = await import(pathToFileURL(join(host.workspace, 'lib', 'notification-quiet-hours.js')).href)
  // A window that is guaranteed to contain "now": two hours before and after
  // the current UTC wall-clock minute. Its end is also the digest time.
  const local = quiet.quietHoursLocalTime(Date.now(), 'UTC')
  const start = quiet.formatClockTime((local.minuteOfDay - 120 + 1440) % 1440)
  const end = quiet.formatClockTime((local.minuteOfDay + 120) % 1440)
  const secondHost = await openRealHost({
    bundle: true,
    home: seeded.home,
    extraPatch: `- id: superagent-workbench
  config:
    notify:
      quietHours:
        enabled: true
        start: ${JSON.stringify(start)}
        end: ${JSON.stringify(end)}
        digestAt: ${JSON.stringify(end)}
        timeZone: UTC
      larkCli:
        transport: lark-cli
        command: ${JSON.stringify(fakeLark.scriptPath)}
        profile: ''
        chatAllowlist:
          - ${CHAT}
`,
  })
  const observer = secondHost.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
  const observed = []
  const rawObserve = observer.observe
  observer.observe = function (workspace, feature) {
    const result = rawObserve.call(this, workspace, feature)
    observed.push(result)
    return result
  }
  let dlHandle
  try {
    dlHandle = await secondHost.ctx.agents.create({
      sessionId: seeded.sessionId,
      meta: { cwd: seeded.workspace },
      agentOptions: { provider: 'harness-fake', model: 'fake-model' },
    })
    const written = await callTool(secondHost.ctx, dlHandle.agent, 'superagent_workspace', {
      action: 'set-delivery-summary',
      feature: FEATURE,
      title: DELIVERY_TITLE,
      summary: DELIVERY_SUMMARY,
    })
    assert.equal(written.isError, false, written.text)
    await waitFor(() => observed.length === 1, 'the summary write in quiet hours to observe the feature')
    const submit = await observed[0]
    assert.deepEqual(submit.events.map(event => event.kind), ['run.completed'])
    assert.deepEqual(submit.results.map(result => result.outcome), ['buffered'],
      'the write is observed, but quiet hours hold the delivery')

    const held = JSON.parse(await readFile(join(seeded.dataDir, 'notifications.json'), 'utf8'))
    const heldDeliveries = pendingRunCompleted(held.pending)
    assert.equal(heldDeliveries.length, 1, 'exactly one run.completed delivery waits in quiet hours')
    assert.equal(heldDeliveries[0].reason, 'quiet-hours')
    assert.equal(heldDeliveries[0].stateVersion, 'completed:review-1')
    assert.deepEqual(runCompletedLastSent(held.lastSent), {},
      'no run.completed delivery is marked sent while it waits')
    assert.equal((await readDeliveryInvocations(fakeLark.logPath)).length, 0,
      'quiet hours never send the run.completed delivery through lark-cli')

    const policy = secondHost.ctx.get(modules.policy.NOTIFY_POLICY_SERVICE_NAME)
    assert.ok(policy)
    const beforeDigest = await policy.tick({ now: Date.parse(heldDeliveries[0].dueAt) - 60_000 })
    assert.equal(beforeDigest.sent.length + beforeDigest.digests.length, 0)
    assert.equal((await readDeliveryInvocations(fakeLark.logPath)).length, 0,
      'the delivery still waits before its digest time')

    const morning = await policy.tick({ now: Date.parse(heldDeliveries[0].dueAt) + 1000 })
    assert.equal(morning.sent.length, 1, 'the morning tick sends the delivery as its own message')
    assert.equal(morning.digests.length, 0, 'the delivery is not folded into a digest')
    const invocations = await waitForDeliveryInvocations(fakeLark.logPath, 1, 'the morning delivery')
    const payload = JSON.parse(invocations[0].stdin)
    assert.equal(hostFlagValue(invocations[0].args, '--msg-type'), 'interactive',
      'the morning delivery tick still sends the delivery as its own display card')
    assert.equal(payload.schema, '2.0')
    assert.equal(payload.header.title.content, DELIVERY_TITLE)
    assert.equal(cardMainMarkdown(payload).trimEnd().split('\n').length, 3)
    const delivered = JSON.parse(await readFile(join(seeded.dataDir, 'notifications.json'), 'utf8'))
    assert.equal(delivered.pending.length, 0)
    assert.deepEqual(runCompletedLastSent(delivered.lastSent), {
      [JSON.stringify([CHAT, seeded.workspace, FEATURE, 'run.completed'])]: 'completed:review-1',
    }, 'the morning tick records exactly one run.completed delivery')

    // The same summary again after the morning digest is still the same version.
    const again = await callTool(secondHost.ctx, dlHandle.agent, 'superagent_workspace', {
      action: 'set-delivery-summary',
      feature: FEATURE,
      title: DELIVERY_TITLE,
      summary: DELIVERY_SUMMARY,
    })
    assert.equal(again.isError, false, again.text)
    await waitFor(() => observed.length === 2, 'the post-digest repeated write to observe once')
    assert.deepEqual((await observed[1]).results.map(result => result.outcome), ['suppressed'])
    assert.equal((await readDeliveryInvocations(fakeLark.logPath)).length, 1)
  } finally {
    observer.observe = rawObserve
    await dlHandle?.dispose()
    await secondHost.close()
  }
})

/* ------------------------------------------------------------------------- *
 * feishu-human-loop/05: buffered findings snapshots are retracted once a pass
 * or run.completed supersedes them, in quiet hours and under rate limiting.
 * ------------------------------------------------------------------------- */

/**
 * A real Host home with one done ticket and a recorded overall-review findings
 * cycle 3, plus a subscribed notification state. No run record and no delivery
 * summary are written yet: a later pass alone produces no event, and the
 * delivery appears only once the Domain Lead's summary is added.
 */
async function seedFindingsBufferHome(label, options = {}) {
  const home = await mkdtemp(join(host.home, `${label}-`))
  const rawWorkspace = join(home, 'workspace')
  const issues = join(rawWorkspace, '.scratch', FEATURE, 'issues')
  await mkdir(issues, { recursive: true })
  await writeFile(
    join(issues, '01-first.md'),
    ticketBody('01', 'first ticket').replace('**Execution:** pending', '**Execution:** done'),
    'utf8',
  )
  const workspace = await realpath(rawWorkspace)
  const dataDir = join(home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  const key = `${workspace}\u0000${FEATURE}`
  const at = '2026-12-22T00:00:00.000Z'
  await writeFile(join(dataDir, 'notifications.json'), JSON.stringify({
    version: 1,
    subscriptions: [{ chatId: CHAT, workspace, feature: FEATURE, by: 'human', at }],
    workspaceSwitches: [{ workspace, enabled: true, chatId: CHAT }],
    featureSwitches: [],
    lastSent: {},
    bucket: {
      [CHAT]: { tokens: options.tokens ?? 0, updatedAt: options.bucketUpdatedAt ?? at },
    },
    pending: [],
  }), 'utf8')
  const record = (cycle, verdict) => ({
    workspace,
    feature: FEATURE,
    reviewer: 'main-controller',
    reviewerKind: 'main-controller',
    verdict,
    summary: verdict === 'pass' ? 'the feature meets the spec' : 'the feature still needs one follow-up',
    findings: verdict === 'pass' ? [] : ['the follow-up is not finalised'],
    findingTaskIds: verdict === 'pass' ? [] : ['demo/02'],
    reviewedTaskIds: ['demo/01'],
    cycle,
    recordedAt: at,
    file: `.scratch/${FEATURE}/reviews/main-controller.md`,
    referenceTaskId: 'demo/01',
    requestFingerprint: `findings-fingerprint-${cycle}`,
  })
  const writeReview = async (cycle, verdict) => {
    await writeFile(join(dataDir, 'reviews.json'), JSON.stringify({
      version: 1,
      reviews: { [key]: record(cycle, verdict) },
    }), 'utf8')
  }
  const writeSummary = async () => {
    await writeFile(join(dataDir, 'delivery-summaries.json'), JSON.stringify({
      version: 1,
      summaries: {
        [key]: {
          workspace,
          feature: FEATURE,
          title: DELIVERY_TITLE,
          summary: DELIVERY_SUMMARY,
          by: 'findings-retract-main',
          createdAt: at,
          updatedAt: at,
        },
      },
    }), 'utf8')
  }
  const readNotifications = async () => JSON.parse(
    await readFile(join(dataDir, 'notifications.json'), 'utf8'),
  )
  await writeReview(options.cycle ?? 3, 'findings')
  return { home, workspace, dataDir, key, at, writeReview, writeSummary, readNotifications }
}

test('quiet hours retract buffered findings after a pass and after a run.completed delivery on the real Host', async () => {
  const seeded = await seedFindingsBufferHome('findings-quiet-retract', {
    tokens: 6,
    bucketUpdatedAt: '2026-12-22T00:00:00.000Z',
  })
  const fakeLark = await installFakeLarkCli('findings-quiet-retract')
  const quiet = await import(pathToFileURL(join(host.workspace, 'lib', 'notification-quiet-hours.js')).href)
  // A window guaranteed to contain "now": two hours before and after the
  // current UTC wall-clock minute. Its end is the morning digest time.
  const local = quiet.quietHoursLocalTime(Date.now(), 'UTC')
  const start = quiet.formatClockTime((local.minuteOfDay - 120 + 1440) % 1440)
  const end = quiet.formatClockTime((local.minuteOfDay + 120) % 1440)
  const secondHost = await openRealHost({
    bundle: true,
    home: seeded.home,
    extraPatch: `- id: superagent-workbench
  config:
    notify:
      quietHours:
        enabled: true
        start: ${JSON.stringify(start)}
        end: ${JSON.stringify(end)}
        digestAt: ${JSON.stringify(end)}
        timeZone: UTC
      larkCli:
        transport: lark-cli
        command: ${JSON.stringify(fakeLark.scriptPath)}
        profile: ''
        chatAllowlist:
          - ${CHAT}
`,
  })
  try {
    const observer = secondHost.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
    const policy = secondHost.ctx.get(modules.policy.NOTIFY_POLICY_SERVICE_NAME)
    assert.ok(observer)
    assert.ok(policy)

    // Booting the real Host reconciles the feature and buffers the findings
    // interrupt inside quiet hours; nothing reaches lark-cli.
    let state = await seeded.readNotifications()
    assert.equal(state.pending.length, 1, 'the boot observation buffers exactly one interrupt')
    const held = state.pending[0]
    assert.equal(held.eventKind, 'run.lifecycle')
    assert.equal(held.stateVersion, 'run-lifecycle:review:findings:cycle-3')
    assert.equal(held.reason, 'quiet-hours')
    const digestAtMs = Date.parse(held.dueAt)
    assert.ok(digestAtMs > Date.now(), 'the quiet-hours digest is still ahead')
    assert.equal((await readLarkInvocationLog(fakeLark.logPath)).length, 0,
      'quiet hours never send the buffered findings interrupt')

    // A pass alone (no delivery summary yet) produces no event and retracts
    // the stale findings snapshot on the next observation.
    await seeded.writeReview(4, 'pass')
    const passed = await observer.observe(seeded.workspace, FEATURE)
    assert.deepEqual(passed.events, [], 'a pass without delivery text emits no event')
    state = await seeded.readNotifications()
    assert.equal(state.pending.length, 0,
      'the pass observation retracts the buffered findings snapshot before the digest tick')
    assert.equal((await readLarkInvocationLog(fakeLark.logPath)).length, 0)

    // A fresh findings cycle is buffered again; adding the delivery summary and
    // recording a pass makes run.completed appear and retracts that snapshot on
    // the same observation.
    await seeded.writeReview(5, 'findings')
    const findings = await observer.observe(seeded.workspace, FEATURE)
    assert.deepEqual(findings.events.map(event => event.stateVersion), [
      'run-lifecycle:review:findings:cycle-5',
    ])
    state = await seeded.readNotifications()
    assert.deepEqual(
      state.pending.map(entry => [entry.eventKind, entry.stateVersion, entry.reason]),
      [['run.lifecycle', 'run-lifecycle:review:findings:cycle-5', 'quiet-hours']],
    )
    await seeded.writeSummary()
    await seeded.writeReview(6, 'pass')
    const completed = await observer.observe(seeded.workspace, FEATURE)
    assert.deepEqual(completed.events.map(event => event.kind), ['run.completed'])
    state = await seeded.readNotifications()
    assert.deepEqual(
      state.pending.map(entry => [entry.eventKind, entry.stateVersion, entry.reason]),
      [['run.completed', 'completed:review-6', 'quiet-hours']],
      'the run.completed observation retracts the old findings snapshot and buffers only the delivery',
    )

    const early = await policy.tick({ now: digestAtMs - 60_000 })
    assert.equal(early.sent.length + early.digests.length, 0)
    assert.equal((await readLarkInvocationLog(fakeLark.logPath)).length, 0,
      'nothing goes out before the morning digest time')

    const morning = await policy.tick({ now: digestAtMs + 1000 })
    assert.equal(morning.sent.length, 1, 'the morning tick sends only the delivery as its own message')
    assert.equal(morning.digests.length, 0, 'no old findings digest is produced')
    const invocations = await readLarkInvocationLog(fakeLark.logPath)
    assert.equal(invocations.length, 1)
    const payload = JSON.parse(invocations[0].stdin)
    assert.equal(hostFlagValue(invocations[0].args, '--msg-type'), 'interactive',
      'the morning delivery is a display card')
    assert.equal(payload.schema, '2.0')
    assert.equal(payload.header.title.content, DELIVERY_TITLE)
    assert.equal(cardMainMarkdown(payload).trimEnd().split('\n').length, 3)
    assert.doesNotMatch(JSON.stringify(invocations), /overall review findings|recorded findings|cycle 3|cycle 5/u,
      'the superseded findings snapshots never reach lark-cli')
    assert.equal((await seeded.readNotifications()).pending.length, 0)
  } finally {
    await secondHost.close()
  }
})

test('rate limiting retracts superseded findings, keeps the still-current cycle and sends it exactly once on the real Host', async () => {
  const bootNow = new Date().toISOString()
  const seeded = await seedFindingsBufferHome('findings-rate-limit-retract', {
    tokens: 0,
    bucketUpdatedAt: bootNow,
  })
  const fakeLark = await installFakeLarkCli('findings-rate-limit-retract')
  const secondHost = await openRealHost({
    bundle: true,
    home: seeded.home,
    extraPatch: `- id: superagent-workbench
  config:
    notify:
      quietHours:
        enabled: false
      larkCli:
        transport: lark-cli
        command: ${JSON.stringify(fakeLark.scriptPath)}
        profile: ''
        chatAllowlist:
          - ${CHAT}
`,
  })
  try {
    const observer = secondHost.ctx.get(modules.observer.NOTIFY_OBSERVER_SERVICE_NAME)
    const policy = secondHost.ctx.get(modules.policy.NOTIFY_POLICY_SERVICE_NAME)
    assert.ok(observer)
    assert.ok(policy)

    // The token bucket starts empty: the boot observation folds the findings
    // interrupt into the rate-limit pending buffer instead of sending it.
    let state = await seeded.readNotifications()
    assert.equal(state.pending.length, 1)
    const held = state.pending[0]
    assert.equal(held.eventKind, 'run.lifecycle')
    assert.equal(held.stateVersion, 'run-lifecycle:review:findings:cycle-3')
    assert.equal(held.reason, 'rate-limit')
    const dueAt = Date.parse(held.dueAt)
    assert.equal((await readLarkInvocationLog(fakeLark.logPath)).length, 0)

    // Re-observing the same findings cycle keeps its pending snapshot.
    const replay = await observer.observe(seeded.workspace, FEATURE)
    assert.deepEqual(replay.events.map(event => event.stateVersion), ['run-lifecycle:review:findings:cycle-3'])
    state = await seeded.readNotifications()
    assert.deepEqual(state.pending.map(entry => [entry.stateVersion, entry.reason]), [
      ['run-lifecycle:review:findings:cycle-3', 'rate-limit'],
    ], 'the still-current findings cycle is not retracted by its own replay')

    // A newer findings cycle supersedes the buffered cycle 3 snapshot.
    await seeded.writeReview(4, 'findings')
    const next = await observer.observe(seeded.workspace, FEATURE)
    assert.deepEqual(next.events.map(event => event.stateVersion), ['run-lifecycle:review:findings:cycle-4'])
    state = await seeded.readNotifications()
    assert.deepEqual(state.pending.map(entry => [entry.stateVersion, entry.reason]), [
      ['run-lifecycle:review:findings:cycle-4', 'rate-limit'],
    ], 'the rate-limit snapshot of the superseded cycle is retracted')
    assert.equal((await readLarkInvocationLog(fakeLark.logPath)).length, 0)

    // At the next window one token refills and the still-current cycle leaves
    // exactly once in the digest; the retracted cycle 3 never appears.
    const due = await policy.tick({ now: dueAt + 1000 })
    assert.equal(due.digests.length, 1)
    assert.equal(due.sent.length, 0)
    let invocations = await readLarkInvocationLog(fakeLark.logPath)
    assert.equal(invocations.length, 1)
    const digestPayload = JSON.parse(invocations[0].stdin)
    assert.equal(digestPayload.zh_cn.title, 'Progress summary')
    const digestText = digestPayload.zh_cn.content[0][0].text
    assert.match(digestText, /^\*\*Worth noting\*\*$/mu)
    assert.match(digestText, /^### The overall review still has issues to address · requirement `demo`$/mu)
    assert.match(digestText, /^  - \*\*What happened:\*\* The overall review \(cycle 4\) found issues that still need to be addressed, so this work cannot be delivered yet\.$/mu)
    assert.match(digestText, /^Nothing is needed from you right now\.$/mu)
    assert.doesNotMatch(digestText, /cycle 3/u, 'the retracted rate-limit findings snapshot is never sent')
    assert.doesNotMatch(digestText, /\[Superagent|`findings`|review-findings|overall review \(cycle 4\) for this feature recorded findings/u)

    const later = await policy.tick({ now: dueAt + 2 * 60_000 })
    assert.equal(later.sent.length + later.digests.length, 0)
    invocations = await readLarkInvocationLog(fakeLark.logPath)
    assert.equal(invocations.length, 1, 'the current findings cycle is sent only once')

    const replayAfter = await observer.observe(seeded.workspace, FEATURE)
    assert.deepEqual(replayAfter.events.map(event => event.stateVersion), ['run-lifecycle:review:findings:cycle-4'])
    assert.deepEqual(replayAfter.results.map(result => result.outcome), ['suppressed'])
    assert.equal((await readLarkInvocationLog(fakeLark.logPath)).length, 1)

    // A fresh findings cycle buffered under the still-empty bucket is retracted
    // when a pass with written delivery text produces run.completed.
    await seeded.writeReview(5, 'findings')
    const buffered = await observer.observe(seeded.workspace, FEATURE)
    assert.deepEqual(buffered.events.map(event => event.stateVersion), ['run-lifecycle:review:findings:cycle-5'])
    state = await seeded.readNotifications()
    assert.deepEqual(state.pending.map(entry => [entry.eventKind, entry.stateVersion, entry.reason]), [
      ['run.lifecycle', 'run-lifecycle:review:findings:cycle-5', 'rate-limit'],
    ])
    await seeded.writeSummary()
    await seeded.writeReview(6, 'pass')
    const completed = await observer.observe(seeded.workspace, FEATURE)
    assert.deepEqual(completed.events.map(event => event.kind), ['run.completed'])
    state = await seeded.readNotifications()
    assert.deepEqual(state.pending.map(entry => [entry.eventKind, entry.stateVersion]), [
      ['run.completed', 'completed:review-6'],
    ], 'the run.completed observation retracts the stale rate-limit findings snapshot')
    assert.equal((await readLarkInvocationLog(fakeLark.logPath)).length, 1,
      'no superseded findings snapshot reaches lark-cli under rate limiting')
  } finally {
    await secondHost.close()
  }
})
