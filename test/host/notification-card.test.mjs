/**
 * Real Host acceptance for human-friendly-notifications/03: a fake `lark-cli`
 * executable proves the whole human decision card loop over the real
 * `ctx.subprocess`, the real `sessionController.prompt` path and the real
 * notification / human-decision stores:
 *
 *   send decision card (title + four lines + 2x2 buttons)
 *   -> stderr ready marker -> stdout callback NDJSON
 *   -> queue-mode prompt into the Portfolio Controller Session -> card update
 *   -> "see details" sends the detailed card version into the same chat exactly once
 *
 * It also proves the detail send is idempotent across a redelivered event and a
 * consumer reconnect, that the detail click never prompts the controller, and
 * that Host dispose stops the persistent consumer. authorization-card-run/02
 * adds the real-observer authorization card: its "act" click relays one Host
 * `requirement-handoff` notification card to the controller (no user reply, no
 * authority / batch / grant write, no second evidence card on replay).
 */

import assert from 'node:assert/strict'
import { appendFile, chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { emitText, ticketBody } from './helpers/workspace-run-script.mjs'

const CHAT = 'oc_card_host_chat'
const FEATURE = 'demo'
const CONTROLLER_SESSION = 'card-host-controller'
const OPERATOR = 'ou_card_operator'
const OPERATOR_NAME = 'Card Operator'
const UNKNOWN_OPERATOR = 'ou_card_operator_unknown'
const NOW = '2026-12-29T00:00:00.000Z'
const EVENT_ID = 'evt-card-host-1'
const DETAIL_EVENT_ID = 'evt-card-host-detail-1'
const CALLBACK_TOKEN = 'callback-token-host-1'

let host
let ctx
let consumer
let sender
let workspace
let notificationFile
let decisionFile
let invocationsFile
let eventsFile
let consumePidFile
let consumeStartsFile
let exitsFile
let adapterDispose
let controllerHandle

function hostFlagValue(argv, flag) {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return ''
  }
}

async function readJsonLines(path) {
  const text = await readText(path)
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line))
}

async function lineCount(path) {
  return (await readText(path)).split('\n').filter(Boolean).length
}

async function waitFor(predicate, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

function eventText(event) {
  const content = event.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block?.type === 'text').map(block => block.text).join('')
}

/** Controller user messages that carry this card action's audit actionId. */
async function controllerChoiceMessages(actionId) {
  const snapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  return snapshot.events
    .filter(event => event.type === 'user/message' && eventText(event).includes(actionId))
    .map(event => eventText(event))
}

/** Controller messages that carry a Host `requirement-handoff` notification card. */
async function controllerHandoffMessages() {
  const snapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  return snapshot.events.filter(event => event.type === 'user/message'
    && event.data.source?.kind === 'superagent-session-notification'
    && event.data.source?.notification === 'requirement-handoff')
}

/** Every `lark-cli` card send (`--msg-type interactive`). */
async function cardSends() {
  return (await readJsonLines(invocationsFile))
    .filter(entry => entry.kind === 'send' && hostFlagValue(entry.args, '--msg-type') === 'interactive')
}

/** Every `lark-cli` post send (`--msg-type post`), used by the detail message. */
async function postSends() {
  return (await readJsonLines(invocationsFile))
    .filter(entry => entry.kind === 'send' && hostFlagValue(entry.args, '--msg-type') === 'post')
}

/** Every operator display-name lookup through `lark-cli contact +get-user`. */
async function contactLookups() {
  return (await readJsonLines(invocationsFile))
    .filter(entry => entry.kind === 'contact-get-user')
}

/**
 * Return a human-decision card's buttons for either the legacy 2x2 `action`
 * rows or the weighted `column_set` grid introduced by
 * authorization-card-run/04 (whose buttons carry `width: 'fill'` so they span
 * the equal-width columns). This keeps the operator-name tests green while
 * the grid change is still on its own task branch and after it lands.
 */
function decisionCardButtons(card, label) {
  const elements = card.elements ?? card.body?.elements ?? []
  const actionRows = elements.filter(element => element.tag === 'action')
  const gridRows = elements.filter(element => element.tag === 'column_set')
  assert.equal(actionRows.length === 0 || gridRows.length === 0, true, `${label}: one button layout`)
  if (gridRows.length > 0) {
    if (gridRows.length === 1 && gridRows[0].flex_mode === 'flow') {
      const row = gridRows[0]
      assert.ok(row.columns.length >= 2, `${label}: one column per real option`)
      assert.deepEqual(row.columns.map(column => column.width), row.columns.map(() => 'auto'),
        `${label}: option columns size to their buttons and flow-wrap`)
      assert.deepEqual(
        row.columns.map(column => column.elements.map(element => element.tag)),
        row.columns.map(() => ['button']),
        `${label}: one direct button per option column`,
      )
      assert.deepEqual(
        row.columns.map(column => column.elements.map(element => element.width)),
        row.columns.map(() => ['default']),
        `${label}: natural button widths for the responsive row`,
      )
      return row.columns.flatMap(column => column.elements).map(button => withButtonValue(button))
    }
    assert.equal(gridRows.length, 2, `${label}: two button rows`)
    for (const row of gridRows) {
      assert.equal(row.flex_mode, 'none', `${label}: weighted widths stay in effect`)
      assert.deepEqual(row.columns.map(column => column.width), ['weighted', 'weighted'], `${label}: weighted columns`)
      assert.deepEqual(row.columns.map(column => column.weight), [1, 1], `${label}: equal column weights`)
      assert.deepEqual(
        row.columns.map(column => column.elements.map(element => element.tag)),
        [['button'], ['button']],
        `${label}: one direct button per column`,
      )
      assert.deepEqual(
        row.columns.map(column => column.elements.map(element => element.width)),
        [['fill'], ['fill']],
        `${label}: every button fills its equal-width column`,
      )
    }
    assert.deepEqual(
      gridRows.map(row => row.columns.map(column => `${column.width}:${column.weight}`)),
      [['weighted:1', 'weighted:1'], ['weighted:1', 'weighted:1']],
      `${label}: all rows share the same column edges`,
    )
    return gridRows.flatMap(row => row.columns.flatMap(column => column.elements))
      .map(button => withButtonValue(button))
  }
  assert.equal(actionRows.length, 2, `${label}: two button rows`)
  assert.deepEqual(actionRows.map(row => row.layout), ['bisected', 'bisected'], `${label}: two equal columns each`)
  return actionRows.flatMap(row => row.actions ?? []).map(button => withButtonValue(button))
}

/** Card 2.0 buttons carry their callback payload in `behaviors[0].value`. */
function withButtonValue(button) {
  if (button.value !== undefined) return button
  return { ...button, value: button.behaviors?.[0]?.value }
}

/** One escalated human decision request: the only production needs-human event. */
function decisionEvent(id, version, title, overrides = {}) {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    displayTitle: '登录改造',
    stateVersion: `needs-human:${id}@v${version}`,
    itemKey: `decision:${id}`,
    tickets: [],
    humanDecision: {
      id,
      version,
      task: id === 'hd-host-01' ? '01-first' : '02-second',
      title,
      decide: id === 'hd-host-01'
        ? 'Allow src/outside-scope.ts?'
        : 'Use the release branch?',
      whyNow: id === 'hd-host-01'
        ? 'The ticket stopped because the write scope is too narrow.'
        : 'Both candidate branches pass the acceptance run.',
      recommendation: id === 'hd-host-01'
        ? 'Widen the write scope and rerun the ticket.'
        : 'Use main; the release branch adds no value.',
      howToReply: 'Reply 1 to agree / 2 to say something else / 3 to leave it for now.',
      options: [
        { id: 'widen', label: 'Widen the write scope', role: 'act', consequence: 'The ticket can rerun.' },
        { id: 'keep', label: 'Keep the current scope', role: 'decline' },
        { id: 'later', label: 'Decide later', role: 'hold' },
      ],
      recommendedOptionId: 'widen',
    },
    ...overrides,
  }
}

/** One open major repair request with the controller's written title + four lines. */
function repairEvent(id, version, title) {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: `needs-human:repair:${id}@v${version}`,
    itemKey: `repair:${id}`,
    tickets: [],
    majorRepair: {
      id,
      version,
      task: '06',
      title,
      decide: 'May this repair touch code outside the ticket write scope?',
      whyNow: 'Without it the rerun is refused again.',
      recommendation: 'Widen this one scope, then let the Domain Lead close it.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
      options: [
        { id: 'widen', label: 'Extend the repair scope', role: 'act' },
        { id: 'keep', label: 'Keep the current scope', role: 'decline' },
        { id: 'later', label: 'Decide later', role: 'hold' },
      ],
      recommendedOptionId: 'widen',
    },
  }
}

/** One legacy per-ticket needs-human event (a non-`humanDecision` card). */
function legacyNeedsHumanEvent(id, stateVersion) {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion,
    tickets: [{
      id,
      title: 'Legacy ticket',
      execution: 'blocked',
      file: `.scratch/${FEATURE}/issues/${id}.md`,
    }],
  }
}

function callbackEvent(actionId, choice = 'act', overrides = {}) {
  return {
    type: 'card.action.trigger',
    event_id: EVENT_ID,
    operator_id: OPERATOR,
    chat_id: CHAT,
    message_id: 'om_card_host_sent',
    token: CALLBACK_TOKEN,
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-needs-human', actionId, choice }),
    ...overrides,
  }
}

function detailCallbackEvent(actionId, overrides = {}) {
  return {
    type: 'card.action.trigger',
    event_id: DETAIL_EVENT_ID,
    operator_id: OPERATOR,
    chat_id: CHAT,
    message_id: 'om_card_host_sent',
    token: CALLBACK_TOKEN,
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-human-decision-detail', actionId }),
    ...overrides,
  }
}

function readState() {
  return readFile(notificationFile, 'utf8').then(text => JSON.parse(text))
}

/** One stored decision request, as `human-decisions.json` keeps it. */
function decisionRecord(id, task, title, overrides = {}) {
  return {
    id,
    workspace,
    feature: FEATURE,
    task,
    title,
    decide: 'Allow the change?',
    whyNow: 'The ticket stopped on this question.',
    recommendation: 'Widen the scope and rerun.',
    howToReply: 'Reply 1 to agree / 2 to say something else / 3 to leave it for now.',
    source: { kind: 'needs-decision', task, title },
    details: {
      execution: 'needs-decision',
      lastExecution: 4,
      lastExecutionStatus: 'failed',
      summary: 'The acceptance run failed on the stale fixture.',
      continuation: 'Re-run the live acceptance after fixing the fixture.',
      unresolved: ['Confirm the stale fixture before closing.'],
      needs: ['answer'],
    },
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx

  workspace = join(host.home, 'card-host-workspace')
  await mkdir(join(workspace, '.scratch', FEATURE, 'issues'), { recursive: true })

  const dataDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  // These cases assert immediate delivery; do not let the wall clock's quiet
  // hours change the outcome (the quiet-hours rules have their own tests).
  await writeFile(join(dataDir, 'notification-quiet-hours.json'),
    JSON.stringify({ enabled: false, start: '22:00', end: '08:00' }), 'utf8')
  notificationFile = join(dataDir, 'notifications.json')
  decisionFile = join(dataDir, 'human-decisions.json')
  // The workspace switch's resolved target is enough for sender.publish: the
  // sender only needs the allowlist + ctx.subprocess, not a gateway binding.
  await writeFile(notificationFile, JSON.stringify({
    version: 1,
    subscriptions: [],
    workspaceSwitches: [{ workspace, enabled: true, chatId: CHAT }],
    featureSwitches: [],
    lastSent: {},
    bucket: {},
    pending: [],
  }), 'utf8')
  // The detail button reads the request from the real ledger at click time.
  await writeFile(decisionFile, JSON.stringify({
    version: 1,
    requests: {
      'hd-host-01': decisionRecord('hd-host-01', '01-first', 'Choose the write scope'),
      'hd-host-02': decisionRecord('hd-host-02', '02-second', 'Choose the second scope'),
    },
  }), 'utf8')
  // The authorization-card handoff entry looks the Workspace up in the plugin's
  // own records; this observer-only fixture was not bound through the panel.
  await writeFile(join(dataDir, 'workspaces.json'), JSON.stringify({
    version: 1,
    workspaces: {
      [workspace]: {
        root: workspace,
        title: 'Card Host Workbench',
        initEligible: false,
        origin: 'imported',
        createdAt: NOW,
        updatedAt: NOW,
      },
    },
  }), 'utf8')
  await writeFile(join(dataDir, 'portfolio-controller.json'), JSON.stringify({
    version: 1,
    controller: {
      sessionId: CONTROLLER_SESSION,
      name: 'Portfolio Controller',
      createdAt: NOW,
      updatedAt: NOW,
      promptedAt: NOW,
    },
  }), 'utf8')

  const controlDir = await mkdtemp(join(host.home, 'fake-lark-control-'))
  invocationsFile = join(controlDir, 'invocations.jsonl')
  eventsFile = join(controlDir, 'events.ndjson')
  consumePidFile = join(controlDir, 'consume.pid')
  consumeStartsFile = join(controlDir, 'consume-starts.log')
  exitsFile = join(controlDir, 'exits.log')
  await writeFile(eventsFile, '', 'utf8')
  await writeFile(exitsFile, '', 'utf8')

  const scriptPath = join(controlDir, 'lark-cli.mjs')
  const script = [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'",
    `const DIR = ${JSON.stringify(controlDir)}`,
    "const LOG = DIR + '/invocations.jsonl'",
    "const EVENTS = DIR + '/events.ndjson'",
    "const PID = DIR + '/consume.pid'",
    "const STARTS = DIR + '/consume-starts.log'",
    "const EXITS = DIR + '/exits.log'",
    'const args = process.argv.slice(2)',
    "const stdin = () => { try { return readFileSync(0, 'utf8') } catch { return '' } }",
    "const log = entry => appendFileSync(LOG, JSON.stringify(entry) + '\\n')",
    "if (args.includes('event') && args.includes('consume')) {",
    '  writeFileSync(PID, String(process.pid))',
    "  appendFileSync(STARTS, process.pid + '\\n')",
    "  log({ kind: 'consume-start', pid: process.pid, args })",
    "  process.on('SIGTERM', () => { appendFileSync(EXITS, process.pid + '\\n'); process.exit(0) })",
    "  process.stderr.write('[event] consuming as bot\\n')",
    "  process.stderr.write('[event] ready event_key=card.action.trigger\\n')",
    '  let emitted = 0',
    '  const tick = () => {',
    "    let content = ''",
    "    try { content = readFileSync(EVENTS, 'utf8') } catch { content = '' }",
    "    const lines = content.split('\\n').filter(Boolean)",
    "    while (emitted < lines.length) { process.stdout.write(lines[emitted] + '\\n'); emitted += 1 }",
    '  }',
    '  tick()',
    '  setInterval(tick, 20)',
    "} else if (args.includes('+messages-send') || args.includes('+messages-reply')) {",
    '  const body = stdin()',
    "  log({ kind: 'send', args, stdin: body })",
    "  process.stdout.write(JSON.stringify({ code: 0, data: { message_id: 'om_card_host_sent' } }))",
    "} else if (args.includes('+threads-messages-list')) {",
    "  log({ kind: 'thread-lookup', args })",
    "  process.stdout.write(JSON.stringify({ items: [] }))",
    "} else if (args.includes('contact') && args.includes('+get-user')) {",
    "  log({ kind: 'contact-get-user', args })",
    "  const userId = args[args.indexOf('--user-id') + 1]",
    `  if (userId === ${JSON.stringify(OPERATOR)}) {`,
    `    process.stdout.write(JSON.stringify({ ok: true, identity: 'user', data: { user: { name: ${JSON.stringify(OPERATOR_NAME)}, user_id: userId } } }))`,
    '  } else {',
    "    process.stderr.write('permission denied: the user cannot read this contact\\n')",
    '    process.exitCode = 1',
    '  }',
    "} else if (args.includes('api')) {",
    "  log({ kind: 'api', args, stdin: stdin() })",
    "  process.stdout.write(JSON.stringify({ code: 0, msg: 'ok' }))",
    '} else {',
    "  log({ kind: 'other', args })",
    "  process.stdout.write('{}')",
    '}',
  ].join('\n') + '\n'
  await writeFile(scriptPath, script, 'utf8')
  await chmod(scriptPath, 0o755)

  // A real fake-model adapter lets the controller Session accept the queued
  // prompt and persist its user message while the Host runs normally.
  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  class ScriptedAdapter extends LlmAdapter {
    async *stream() {
      yield* emitText('acknowledged')
    }
  }
  adapterDispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())

  controllerHandle = await ctx.agents.create({
    sessionId: CONTROLLER_SESSION,
    meta: { cwd: dataDir },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })

  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({
    notify: {
      larkCli: {
        transport: 'lark-cli',
        command: scriptPath,
        profile: '',
        chatAllowlist: [CHAT],
        cardCallbacks: true,
      },
    },
  }))

  consumer = ctx.get('superagentNotifyCardCallback')
  sender = ctx.get('superagentNotify')
  assert.ok(consumer, 'the Host provides the card callback consumer service')
  assert.ok(sender, 'the Host provides the notification sender service')
  await waitFor(() => consumer.isReady(), 'the fake lark-cli consumer ready marker')
})

after(async () => {
  try {
    adapterDispose?.()
  } catch {
    // The Host may already be closed.
  }
  try {
    await controllerHandle?.dispose()
  } catch {
    // The Host may already be closed.
  }
  await host?.close()
})

test('fake lark-cli: decision card -> ready -> choice callback -> controller prompt -> card update', async () => {
  assert.equal(consumer.isReady(), true, 'ready only after the stderr ready marker')
  const argv = (await readJsonLines(invocationsFile)).find(entry => entry.kind === 'consume-start')?.args ?? []
  assert.equal(argv.includes('event'), true)
  assert.equal(argv.includes('consume'), true)
  assert.equal(argv.includes('card.action.trigger'), true)
  assert.equal(hostFlagValue(argv, '--as'), 'bot')

  const event = decisionEvent('hd-host-01', 1, 'Choose the write scope')
  const published = await sender.publish(event)
  assert.equal(published.results.length, 1)
  assert.equal(published.results[0].outcome, 'sent')

  const sent = await cardSends()
  assert.equal(sent.length, 1, 'the fake lark-cli executable really ran via ctx.subprocess')
  const send = sent[0]
  assert.equal(hostFlagValue(send.args, '--as'), 'bot')
  assert.equal(hostFlagValue(send.args, '--chat-id'), CHAT)
  assert.equal(hostFlagValue(send.args, '--msg-type'), 'interactive')
  assert.equal(hostFlagValue(send.args, '--content'), '-')
  assert.equal(send.args.includes('--markdown'), false, 'a card is not sent as Markdown text')
  const card = JSON.parse(send.stdin)
  assert.equal('zh_cn' in card, false, 'a card payload is not the post JSON envelope')
  assert.equal(card.header.title.content, 'Choose the write scope')
  assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
  const buttons = decisionCardButtons(card, 'decision card')
  assert.deepEqual(buttons.map(button => button.text.content), [
    'Widen the write scope (Recommended)', 'Keep the current scope', 'Decide later',
  ])
  assert.equal(buttons[0].type, 'primary')
  assert.deepEqual(buttons.slice(1).map(button => button.type), ['default', 'default'])
  assert.equal(buttons.some(button => button.type === 'danger'), false, 'no red button')
  assert.equal(buttons.some(button => button.value.kind === 'superagent-human-decision-detail'), false,
    'new cards render no secondary see-details decision button')
  assert.deepEqual(buttons.map(button => button.value.choice), ['act', 'decline', 'hold'])
  for (const generic of ['Act on the suggestion', 'See details', 'I have another idea', 'Leave it for now']) {
    assert.equal(JSON.stringify(card).includes(generic), false, `the decision card renders no generic ${generic}`)
  }
  const body = card.body.elements[0].content
  assert.equal(body, 'You need to decide about “登录改造”. The ticket stopped because the write scope is too narrow.',
    'the body is at most two sentences: the readable requirement name and the existing whyNow')
  assert.equal(body.split('\n').length, 1)
  for (const technical of ['01-first', 'demo', '.scratch/', '/Users/', 'needs-decision']) {
    assert.equal(JSON.stringify(card).includes(technical), false, `${technical} stays off the card`)
  }
  const actionId = buttons.find(button => button.value.choice === 'act').value.actionId
  assert.match(actionId, /^nh_[0-9a-f]{32}$/u)

  const stateAfterSend = await readState()
  const action = stateAfterSend.cardActions[actionId]
  assert.ok(action, 'the delivered card recorded its actionId -> feature / version / chat / semantics map')
  assert.equal(action.itemKind, 'human-decision')
  assert.equal(action.feature, FEATURE)
  assert.equal(action.stateVersion, event.stateVersion)
  assert.equal(action.chatId, CHAT)
  assert.equal(action.detail.task, 'demo/01-first')
  assert.equal(action.detail.version, 1)
  assert.equal(action.consumed, undefined)
  assert.deepEqual(action.choiceLabels, {
    act: 'Widen the write scope', decline: 'Keep the current scope', hold: 'Decide later',
  }, 'the persisted mapping carries the real labels for injection and receipt data')
  assert.equal(action.recommendedOptionId, 'widen')
  assert.equal(action.readOnly, undefined)

  // The operator clicks the "act" button: one NDJSON line on stdout.
  await appendFile(eventsFile, `${JSON.stringify(callbackEvent(actionId))}\n`, 'utf8')
  await waitFor(async () => (await controllerChoiceMessages(actionId)).length === 1, 'the controller choice message')
  const [choiceText] = await controllerChoiceMessages(actionId)
  assert.match(choiceText, /feature: demo/u)
  assert.match(choiceText, /decision "Choose the write scope"/u)
  assert.match(choiceText, /ticket demo\/01-first/u)
  assert.match(choiceText, /choice=act/u)
  assert.match(choiceText, new RegExp(`operator_id=${OPERATOR}`, 'u'))
  assert.match(choiceText, new RegExp(`event_id=${EVENT_ID}`, 'u'))
  assert.match(choiceText, /stateVersion=needs-human:hd-host-01@v1/u)
  assert.ok(choiceText.includes(action.choiceSemantics.act), 'the complete choice semantics reached the controller')

  await waitFor(
    async () => (await readJsonLines(invocationsFile)).some(entry => entry.kind === 'api'),
    'the delayed card update call',
  )
  const apiCalls = (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api')
  assert.equal(apiCalls.length, 1)
  const lookups = await contactLookups()
  assert.equal(lookups.length, 0, 'the button-less receipt needs no contact +get-user display-name lookup')

  const api = apiCalls[0]
  assert.equal(api.args.includes('POST'), true)
  assert.equal(api.args.includes('/open-apis/interactive/v1/card/update'), true)
  assert.equal(hostFlagValue(api.args, '--as'), 'bot')
  assert.equal(hostFlagValue(api.args, '--data'), '-')
  const update = JSON.parse(api.stdin)
  assert.equal(update.token, CALLBACK_TOKEN)
  assert.equal(update.card.schema, '2.0')
  assert.equal(update.card.header.template, 'grey')
  assert.equal(update.card.header.title.content, 'Choose the write scope',
    'the receipt header keeps the original decision question')
  const updateElements = update.card.body.elements
  assert.equal(updateElements.length, 1, 'the receipt is only the question plus the selected option line')
  assert.equal(updateElements[0].tag, 'markdown')
  assert.equal(updateElements[0].content, '**Selected:** Widen the write scope',
    'only the real selected label remains: no recommended suffix, check mark, semantics or operator line')
  const updatedSerialized = JSON.stringify(update.card)
  for (const gone of ['button', 'disabled', 'behaviors', 'column_set', 'callback', '✓', 'Recommended',
    OPERATOR, OPERATOR_NAME, 'operator_id', 'Operator:', 'You need to decide', 'Widen the write scope (Recommended)',
    'This card', '按钮']) {
    assert.equal(updatedSerialized.includes(gone), false, `the receipt never keeps ${gone}`)
  }
  assert.equal(update.card.body.elements[0].content.includes(action.choiceSemantics.act), false,
    'the long choice-semantics explanation stays only in the controller reply, not on the receipt')

  await waitFor(async () => {
    const state = await readState()
    const consumed = state.cardActions[actionId].consumed
    return consumed?.injected === true && consumed?.cardUpdated === true
  }, 'the consumed action mapping')
  const consumed = (await readState()).cardActions[actionId].consumed
  assert.equal(consumed.eventId, EVENT_ID)
  assert.equal(consumed.operatorId, OPERATOR)
  assert.equal(consumed.choice, 'act')
  assert.equal(consumed.messageId, 'om_card_host_sent')
})

test('fake lark-cli: an already-sent card-style detail callback stays compatible, sends the detailed card once and never prompts', async () => {
  const event = decisionEvent('hd-host-02', 1, 'Choose the second scope')
  const published = await sender.publish(event)
  assert.equal(published.results[0].outcome, 'sent')
  const sends = await cardSends()
  assert.equal(sends.length, 2, 'the second request is its own card')
  const card = JSON.parse(sends[1].stdin)
  const buttons = decisionCardButtons(card, 'second decision card')
  assert.equal(buttons.some(button => button.value.kind === 'superagent-human-decision-detail'), false,
    'the new card renders only its real options, no detail button')
  const actionId = buttons.find(button => button.value.choice === 'act').value.actionId
  // An already-delivered old card carried the detail callback with this same
  // actionId; the retained detail metadata keeps that click protocol working.

  const cardSendsBefore = (await cardSends()).length
  const postSendsBefore = (await postSends()).length
  await appendFile(eventsFile, `${JSON.stringify(detailCallbackEvent(actionId))}\n`, 'utf8')
  await waitFor(async () => (await cardSends()).length === cardSendsBefore + 1, 'the detail card')

  const detail = await cardSends()
  const detailSend = detail.at(-1)
  assert.equal(detail.length, cardSendsBefore + 1, 'the detailed version is one card in the same conversation')
  assert.equal(hostFlagValue(detailSend.args, '--as'), 'bot')
  assert.equal(hostFlagValue(detailSend.args, '--chat-id'), CHAT)
  assert.equal(hostFlagValue(detailSend.args, '--msg-type'), 'interactive')
  assert.equal(hostFlagValue(detailSend.args, '--content'), '-')
  assert.equal(detailSend.args.includes('--markdown'), false)
  const payload = JSON.parse(detailSend.stdin)
  assert.equal(payload.header.title.content, 'Choose the second scope · details', 'the detail heading is the card header')
  assert.equal(payload.schema, '2.0')
  assert.deepEqual(payload.config, { update_multi: true, width_mode: 'default' })
  const text = payload.body.elements[0].content
  assert.match(text, /^- \*\*Ticket:\*\* `demo\/02-second`/mu, 'the detail names the ticket number')
  assert.match(text, /^- \*\*Why:\*\* /mu)
  assert.match(text, /^- \*\*Handling record:\*\*$/mu)
  assert.match(text, /^ {2}- latest execution: #4 failed/mu)
  assert.match(text, /^ {2}- unresolved: Confirm the stale fixture before closing\./mu)
  assert.match(text, /^ {2}- needs you: answer/mu)
  const detailKey = hostFlagValue(detailSend.args, '--idempotency-key')
  assert.ok(detailKey !== undefined && detailKey.length <= 50)

  assert.equal(
    (await controllerChoiceMessages(actionId)).length,
    0,
    'a detail click is not a choice and never prompts the controller',
  )
  assert.equal(
    (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').length,
    1,
    'a detail click does not rewrite the card',
  )

  // A redelivered event id and a second click both stay silent.
  await appendFile(eventsFile, `${JSON.stringify(detailCallbackEvent(actionId))}\n`, 'utf8')
  await appendFile(eventsFile, `${JSON.stringify(detailCallbackEvent(actionId, { event_id: 'evt-card-host-detail-2' }))}\n`, 'utf8')
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal((await cardSends()).length, cardSendsBefore + 1, 'the same request never sends the detail twice')
  assert.equal((await postSends()).length, postSendsBefore, 'the detail never falls back to the post text path')
  const stored = (await readState()).cardActions[actionId]
  assert.equal(stored.detail.sends.filter(entry => entry.sent === true).length, 1)
  assert.equal(stored.consumed, undefined, 'a detail click leaves the choice buttons usable')
})

test('fake lark-cli: a major repair request card shows its real options and its click only replies', async () => {
  const before = (await cardSends()).length
  const event = repairEvent('rr-host-01', 1, 'Allow the extra write scope')
  const published = await sender.publish(event)
  assert.equal(published.results[0].outcome, 'sent')

  const sends = await cardSends()
  assert.equal(sends.length, before + 1, 'the repair request is its own card')
  const card = JSON.parse(sends.at(-1).stdin)
  assert.equal(card.header.title.content, 'Allow the extra write scope')
  assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
  const buttons = decisionCardButtons(card, 'repair card')
  assert.equal(buttons.length, 3)
  assert.deepEqual(buttons.map(button => button.text.content), [
    'Extend the repair scope (Recommended)', 'Keep the current scope', 'Decide later',
  ])
  assert.deepEqual(buttons.map(button => button.type), ['primary', 'default', 'default'])
  assert.deepEqual(buttons.map(button => button.value.choice), ['act', 'decline', 'hold'])
  assert.equal(card.body.elements[0].content, 'Without it the rerun is refused again.',
    'no readable requirement name was supplied, so only the shorter whyNow is shown')
  for (const generic of ['Act on the suggestion', 'See details', 'I have another idea', 'Leave it for now']) {
    assert.equal(JSON.stringify(card).includes(generic), false, `the repair card renders no generic ${generic}`)
  }
  const cardWithoutOpaqueIds = JSON.stringify(card).replace(/nh_[0-9a-f]+/gu, '')
  for (const technical of ['06', 'demo', '.scratch/', '/Users/', 'rr-host-01', 'needs-decision']) {
    assert.equal(cardWithoutOpaqueIds.includes(technical), false, `${technical} stays off the card`)
  }

  const actionId = buttons.find(button => button.value.choice === 'act').value.actionId
  const action = (await readState()).cardActions[actionId]
  assert.ok(action, 'the delivered card records its action mapping')
  assert.equal(action.itemKind, 'human-decision')
  assert.equal(action.itemKey, 'repair:rr-host-01', 'the repair source keeps its own click slot')
  assert.equal(action.detail.requestId, 'rr-host-01')
  assert.equal(action.detail.task, 'demo/06')

  const repairFile = join(host.home, 'data', 'dsh-superagent-workbench', 'repair-requests.json')
  const ledgerBefore = await readText(repairFile)
  // No callback token: the click is injected and recorded, the card itself is
  // not rewritten (this test only needs the reply, not a new card render).
  await appendFile(eventsFile, `${JSON.stringify(callbackEvent(actionId, 'act', {
    event_id: 'evt-card-host-repair-1',
    token: undefined,
  }))}\n`, 'utf8')
  await waitFor(async () => (await controllerChoiceMessages(actionId)).length === 1, 'the repair choice message')
  const [choiceText] = await controllerChoiceMessages(actionId)
  assert.match(choiceText, /choice=act/u)
  assert.match(choiceText, /stateVersion=needs-human:repair:rr-host-01@v1/u)
  assert.match(choiceText, /decision "Allow the extra write scope"/u)
  assert.ok(choiceText.includes(action.choiceSemantics.act), 'the complete choice semantics reached the controller')
  assert.equal(choiceText.includes('"status"'), false, 'the click injects a reply, not an approval or a settle')
  assert.equal(await readText(repairFile), ledgerBefore,
    'clicking the card never writes the repair-request ledger')
  assert.equal(
    (await readState()).cardActions[actionId].consumed?.choice,
    'act',
    'the click is recorded on the card only',
  )
})

test('the real observer turns an unauthorized feature into one authorization card; act relays a Host handoff', async () => {
  const observer = ctx.get('superagentNotifyObserver')
  assert.ok(observer, 'the Host provides the notification observer service')
  const dataDir = join(host.home, 'data', 'dsh-superagent-workbench')
  const issues = join(workspace, '.scratch', FEATURE, 'issues')
  const ticketPath = join(issues, '01-first.md')
  const ticket = ticketBody('01', 'First ready ticket')
  await writeFile(ticketPath, ticket, 'utf8')
  await writeFile(
    join(workspace, '.scratch', FEATURE, 'spec.md'),
    `# ${FEATURE} spec\n\n**Goal:** Exercise the authorization request.\n`,
    'utf8',
  )

  const cardsBefore = (await cardSends()).length
  const observed = await observer.observe(workspace, FEATURE)
  assert.deepEqual(observed.events.map(event => event.kind), ['run.needs-human'],
    'a feature that needs a run without an authorization is one human decision')
  assert.equal(observed.events[0].humanDecision?.source, 'authorization')
  assert.equal(observed.events[0].humanDecision?.task, 'authorization')
  assert.deepEqual(observed.results.map(result => result.outcome), ['sent'])

  const sends = await cardSends()
  assert.equal(sends.length, cardsBefore + 1, 'the real lark-cli delivered one authorization card')
  const card = JSON.parse(sends.at(-1).stdin)
  assert.equal(card.header.title.content, '“First ready ticket” needs a run — authorize?',
    'the system-generated title names the first ready work in the header')
  const serializedBody = card.body.elements[0].content
  assert.equal(serializedBody, 'This requirement has no run authorization yet, so I cannot start.',
    'without a readable display title the shorter reason is neutral and never exposes the feature directory slug')
  assert.equal(serializedBody.includes('demo'), false)
  assert.equal(card.header.title.content.includes('First ready ticket'), true, 'the question still names the concrete ready work')
  assert.equal(serializedBody.includes('change the scope first'), false, 'the old misleading button consequence is gone')
  const buttons = decisionCardButtons(card, 'authorization card')
  assert.deepEqual(buttons.map(button => button.text.content), [
    'Authorize this run (Recommended)', "Don't authorize", 'Leave it for now',
  ])
  assert.deepEqual(buttons.map(button => button.type), ['primary', 'default', 'default'])
  assert.deepEqual(buttons.map(button => button.value.choice), ['act', 'decline', 'hold'])
  for (const generic of ['Act on the suggestion', 'See details', 'I have another idea']) {
    assert.equal(JSON.stringify(card).includes(generic), false, `the authorization card renders no generic ${generic}`)
  }
  const serialized = JSON.stringify(card)
  // By product decision the authorization card names the feature and the ready
  // ticket title; the ticket id, path, Worker and tool names stay off it.
  for (const technical of ['demo/01', '01-first', '.scratch/', '/Users/', 'worker', 'superagent_']) {
    assert.equal(serialized.includes(technical), false, `${technical} stays off the card`)
  }

  // The system wrote the request into the 02 ledger; the ready ticket id is
  // detail data only while its title and the feature are on the card.
  const decisions = JSON.parse(await readFile(decisionFile, 'utf8'))
  const authorization = Object.values(decisions.requests)
    .find(record => record.source.kind === 'authorization')
  assert.ok(authorization, 'the authorization request is a durable human decision record')
  assert.deepEqual(authorization.details.scope, [`${FEATURE}/01`])

  // Re-observing the same need is silent: no repeat, no auto-nag.
  assert.deepEqual((await observer.observe(workspace, FEATURE)).results.map(result => result.outcome), ['suppressed'])
  assert.equal((await cardSends()).length, cardsBefore + 1)

  // Clicking the recommendation is the authorization card's "act" click: it
  // relays one Host requirement-handoff evidence card to the Portfolio
  // Controller instead of injecting the ordinary user choice reply.
  const actionId = buttons.find(button => button.value.choice === 'act').value.actionId
  const handoffsBefore = (await controllerHandoffMessages()).length
  const apiBeforeAuth = (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').length
  await appendFile(eventsFile, `${JSON.stringify(callbackEvent(actionId, 'act', { event_id: 'evt-card-host-auth-act' }))}\n`, 'utf8')
  await waitFor(
    async () => (await controllerHandoffMessages()).length === handoffsBefore + 1,
    'the authorization requirement-handoff card',
  )
  const handoffMessage = (await controllerHandoffMessages()).at(-1)
  assert.equal(handoffMessage.data.source?.kind, 'superagent-session-notification',
    'the controller received a Host notification, not a user choice reply')
  const handoffCard = JSON.parse(eventText(handoffMessage))
  assert.equal(handoffCard.k, 'requirement-handoff')
  assert.equal(handoffCard.a.by, 'human-authorization-card')
  assert.equal(handoffCard.a.ws, workspace, 'the handoff card names the Workspace')
  assert.equal(handoffCard.a.wt, 'Card Host Workbench', 'the handoff card names the Workspace title')
  assert.equal(handoffCard.a.f, FEATURE, 'the handoff card names the feature')
  assert.equal(handoffCard.r.t, 'superagent_portfolio')
  assert.equal(handoffCard.r.a, 'status')
  assert.match(handoffCard.n, /batch_authorize/u, 'the controller is told to authorize only this pair')
  assert.match(handoffCard.ver, /^[0-9a-f]{64}$/u, 'the handoff version carries the click identity')
  assert.equal(
    (await controllerChoiceMessages(actionId)).length,
    0,
    'the authorization act click no longer injects the ordinary user choice reply',
  )
  for (const file of ['portfolio-run-authority.json', 'batches.json', 'run-grants.json']) {
    await assert.rejects(
      () => readFile(join(dataDir, file), 'utf8'),
      (error) => error?.code === 'ENOENT',
      `${file} must not be written by a card click`,
    )
  }
  assert.equal(await readFile(ticketPath, 'utf8'), ticket, 'a card click never changes the ticket')

  // The selected card is still updated, and only after the evidence card was
  // delivered is the action recorded as injected.
  await waitFor(async () => {
    const consumed = (await readState()).cardActions[actionId].consumed
    return consumed?.injected === true && consumed?.cardUpdated === true
  }, 'the authorization action consumed and its card updated')
  const updateCalls = (await readJsonLines(invocationsFile))
    .filter(entry => entry.kind === 'api')
    .slice(apiBeforeAuth)
  assert.equal(updateCalls.length, 1, 'exactly one update call was made for the answered card')
  assert.equal(updateCalls.length, 1, 'the selected authorization card was updated once')
  const updatedCard = JSON.parse(updateCalls[0].stdin).card
  assert.equal(updatedCard.header.template, 'grey')
  assert.equal(updatedCard.header.title.content, '“First ready ticket” needs a run — authorize?',
    'the authorization receipt keeps the original question header')
  assert.deepEqual(updatedCard.body.elements, [{ tag: 'markdown', content: '**Selected:** Authorize this run' }],
    'the authorization receipt names only the real chosen option')
  const updatedSerialized = JSON.stringify(updatedCard)
  for (const gone of ['button', 'disabled', 'behaviors', 'column_set', '✓', 'Recommended',
    'Act on the suggestion', 'This card', '已选择']) {
    assert.equal(updatedSerialized.includes(gone), false, `the authorization receipt never keeps ${gone}`)
  }
  assert.equal(updatedSerialized.includes('Act on the suggestion'), false,
    'the authorization receipt uses the real chosen option, not the old generic label')

  // A repeated callback is ignored from durable state; a reconnect replays the
  // whole events file and must not deliver a second evidence card either.
  await appendFile(eventsFile, `${JSON.stringify(callbackEvent(actionId, 'act', { event_id: 'evt-card-host-auth-act' }))}\n`, 'utf8')
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal((await controllerHandoffMessages()).length, handoffsBefore + 1, 'a repeated callback never relays again')
  assert.equal((await controllerChoiceMessages(actionId)).length, 0)

  const startsBeforeAuthReplay = await lineCount(consumeStartsFile)
  const pidBeforeAuthReplay = Number((await readText(consumePidFile)).trim())
  assert.ok(pidBeforeAuthReplay > 0)
  process.kill(pidBeforeAuthReplay, 'SIGTERM')
  await waitFor(
    async () => (await lineCount(consumeStartsFile)) > startsBeforeAuthReplay,
    'the authorization reconnect replay start',
  )
  await waitFor(() => consumer.isReady(), 'the authorization reconnect replay ready marker')
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal((await controllerHandoffMessages()).length, handoffsBefore + 1,
    'a reconnect replay never relays a second evidence card')
  assert.equal((await controllerChoiceMessages(actionId)).length, 0)

  // The new authorization card renders no see-details button, but an already
  // delivered old card's detail callback with the same actionId stays valid:
  // it answers with the authorization scope and the ready Task once.
  assert.equal(buttons.some(button => button.value.kind === 'superagent-human-decision-detail'), false,
    'the unified authorization card renders no secondary detail button')
  const cardsBeforeDetail = (await cardSends()).length
  const postsBefore = (await postSends()).length
  const choiceMessagesBefore = (await controllerChoiceMessages(actionId)).length
  await appendFile(eventsFile, `${JSON.stringify(detailCallbackEvent(actionId, { event_id: 'evt-card-host-auth-detail' }))}\n`, 'utf8')
  await waitFor(async () => (await cardSends()).length === cardsBeforeDetail + 1, 'the authorization detail card')
  const detailCard = JSON.parse((await cardSends()).at(-1).stdin)
  assert.equal(detailCard.schema, '2.0')
  assert.deepEqual(detailCard.config, { update_multi: true, width_mode: 'default' })
  const detailText = detailCard.body.elements[0].content
  assert.equal(detailCard.header.title.content, '“First ready ticket” needs a run — authorize? · details')
  assert.equal((await postSends()).length, postsBefore, 'the detail never falls back to the post text path')
  assert.match(detailText, /^- \*\*Scope:\*\* `/mu, 'the detail names the feature scope')
  assert.ok(detailText.includes(`- **Scope:** \`${FEATURE}\``), 'the scope line names the feature')
  assert.match(detailText, /^ {2}- scope: demo\/01$/mu, 'the detail names the ready Task the authorization would let run')
  assert.equal(detailText.includes('**Ticket:**'), false, 'an authorization request is not a ticket')
  assert.equal(
    (await controllerChoiceMessages(actionId)).length,
    choiceMessagesBefore,
    'a detail click never prompts the controller',
  )
  const cardsAfterDetail = (await cardSends()).length

  // An effective authorization removes the ask: no event, no new card. The
  // authority is written directly (the human-only panel command is not part of
  // this test), which is exactly the state the gate reads.
  const authority = await import(pathToFileURL(join(host.workspace, 'lib', 'portfolio-run-authority.js')).href)
  await new authority.PortfolioRunAuthorityStore().run(async (state) => {
    authority.grantPortfolioRunAuthority(state, {
      scope: { kind: 'selected', items: [{ workspace, feature: FEATURE }] },
      grantedBy: 'human',
    })
  })
  const authorized = await observer.observe(workspace, FEATURE)
  assert.deepEqual(authorized.events, [], 'an authorized feature has nothing to ask')
  assert.equal((await cardSends()).length, cardsAfterDetail, 'no new card after authorizing')
})

test('fake lark-cli: a click by an operator with no resolvable contact still injects and updates to the button-less receipt without a lookup', async () => {
  const sendsBefore = (await cardSends()).length
  const apiBefore = (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').length
  const event = decisionEvent('hd-host-03', 1, 'Choose the fallback scope')
  const published = await sender.publish(event)
  assert.equal(published.results[0].outcome, 'sent')

  const sends = await cardSends()
  assert.equal(sends.length, sendsBefore + 1, 'the third decision card is its own message')
  const card = JSON.parse(sends.at(-1).stdin)
  const buttons = decisionCardButtons(card, 'fallback decision card')
  const actionId = buttons.find(button => button.value.choice === 'act').value.actionId

  // The operator has no resolvable Feishu display name. The receipt shows only
  // the question and the chosen real label, so no contact lookup is attempted
  // and the injection and in-place update still complete.
  await appendFile(eventsFile, `${JSON.stringify(callbackEvent(actionId, 'act', {
    event_id: 'evt-card-host-fallback-1',
    operator_id: UNKNOWN_OPERATOR,
  }))}\n`, 'utf8')
  await waitFor(
    async () => (await controllerChoiceMessages(actionId)).length === 1,
    'the fallback choice message',
  )
  const [choiceText] = await controllerChoiceMessages(actionId)
  assert.match(choiceText, new RegExp(`operator_id=${UNKNOWN_OPERATOR}`, 'u'),
    'the controller audit message keeps the operator_id even though the card body uses the fallback')

  await waitFor(
    async () => (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').length === apiBefore + 1,
    'the fallback selected-card update',
  )
  const api = (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').at(-1)
  assert.equal(hostFlagValue(api.args, '--as'), 'bot', 'the card update outbound identity is still the bot')
  const update = JSON.parse(api.stdin)
  assert.equal(update.card.header.title.content, 'Choose the fallback scope')
  assert.deepEqual(update.card.body.elements, [{ tag: 'markdown', content: '**Selected:** Widen the write scope' }],
    'the receipt carries only the real chosen label and no operator fallback line')
  const updatedSerialized = JSON.stringify(update.card)
  assert.equal(updatedSerialized.includes(UNKNOWN_OPERATOR), false, 'the receipt never shows any open_id')
  assert.equal(updatedSerialized.includes('operator_id'), false)
  for (const gone of ['button', 'disabled', 'Operator:', 'you', 'This card']) {
    assert.equal(updatedSerialized.includes(gone), false, `the receipt never keeps ${gone}`)
  }

  await waitFor(async () => {
    const state = await readState()
    const consumed = state.cardActions[actionId].consumed
    return consumed?.injected === true && consumed?.cardUpdated === true
  }, 'the fallback consumed action mapping')
  const consumed = (await readState()).cardActions[actionId].consumed
  assert.equal(consumed.operatorId, UNKNOWN_OPERATOR)
  assert.equal(consumed.choice, 'act')

  const lookups = (await contactLookups())
    .filter(entry => hostFlagValue(entry.args, '--user-id') === UNKNOWN_OPERATOR)
  assert.equal(lookups.length, 0, 'the receipt never runs contact +get-user for the operator')
})

test('fake lark-cli: the legacy per-ticket card is Card 2.0 and its selected update drops open_ids', async () => {
  const sendsBefore = (await cardSends()).length
  const apiBefore = (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').length
  const event = legacyNeedsHumanEvent('01-first', 'needs-human:01-first@blocked#host-legacy-1')
  const published = await sender.publish(event)
  assert.equal(published.results.length, 1)
  assert.equal(published.results[0].outcome, 'sent')

  const sends = await cardSends()
  assert.equal(sends.length, sendsBefore + 1, 'the legacy needs-human event is one card')
  const card = JSON.parse(sends.at(-1).stdin)
  assert.equal(card.schema, '2.0')
  assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
  assert.equal(card.elements, undefined, 'Card 2.0 elements live in body.elements')
  assert.equal(card.header.template, 'orange')
  assert.equal(card.header.title.content, '[Superagent needs a human] demo')
  assert.equal(card.open_ids, undefined)
  const elements = card.body.elements
  assert.equal(elements[0].tag, 'markdown')
  assert.match(elements[0].content, /^- `01-first` · Legacy ticket — blocked: /mu)
  assert.equal(elements[1].tag, 'markdown')
  assert.match(elements[1].content, /^\*\*Next step:\*\* /u)
  assert.equal(elements.some(element => element.tag === 'action'), false, 'no Card 1.0 action element')

  const rows = elements.filter(element => element.tag === 'column_set')
  assert.equal(rows.length, 1, 'one actionable item has one three-button row')
  assert.equal(rows[0].flex_mode, 'none')
  assert.deepEqual(rows[0].columns.map(column => column.width), ['weighted', 'weighted', 'weighted'])
  assert.deepEqual(rows[0].columns.map(column => column.weight), [1, 1, 1])
  assert.deepEqual(
    rows[0].columns.map(column => column.elements.map(element => element.tag)),
    [['button'], ['button'], ['button']],
    'one direct button per equal-width column',
  )
  const buttons = rows[0].columns.flatMap(column => column.elements)
  assert.deepEqual(buttons.map(button => button.text.content), ['Act on the suggestion', 'Decline', 'Hold'])
  assert.deepEqual(buttons.map(button => button.type), ['primary', 'default', 'default'])
  assert.equal(buttons.every(button => button.width === 'fill'), true)
  assert.equal(buttons.every(button => button.value === undefined), true, 'Card 2.0 buttons use behaviors')
  assert.equal(buttons.every(button => button.behaviors?.[0]?.type === 'callback'), true)
  const actionIds = buttons.map(button => button.behaviors?.[0]?.value?.actionId)
  assert.equal(new Set(actionIds).size, 1, 'the three choices share one actionId')
  assert.deepEqual(buttons.map(button => button.behaviors?.[0]?.value?.choice), ['act', 'decline', 'hold'])
  assert.equal(buttons.every(button => button.behaviors?.[0]?.value?.kind === 'superagent-needs-human'), true)
  const actionId = actionIds[0]
  assert.match(actionId, /^nh_[0-9a-f]{32}$/u)

  const action = (await readState()).cardActions[actionId]
  assert.ok(action, 'the delivered card recorded its action mapping')
  assert.equal(action.itemKind, 'ticket')
  assert.equal(action.ticketId, '01-first')
  assert.equal(action.stateVersion, event.stateVersion)
  assert.equal(action.consumed, undefined)

  await appendFile(eventsFile, `${JSON.stringify(callbackEvent(actionId, 'act', {
    event_id: 'evt-card-host-legacy-1',
  }))}\n`, 'utf8')
  await waitFor(async () => (await controllerChoiceMessages(actionId)).length === 1, 'the legacy choice message')
  const [choiceText] = await controllerChoiceMessages(actionId)
  assert.match(choiceText, /^\[Superagent Feishu card choice\]/u)
  assert.match(choiceText, /feature: demo/u)
  assert.match(choiceText, /ticket 01-first/u)
  assert.match(choiceText, /choice=act/u)
  assert.ok(choiceText.includes(action.choiceSemantics.act))

  await waitFor(
    async () => (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').length === apiBefore + 1,
    'the legacy selected-card update',
  )
  const api = (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').at(-1)
  assert.equal(hostFlagValue(api.args, '--as'), 'bot')
  const update = JSON.parse(api.stdin)
  assert.equal(update.token, CALLBACK_TOKEN)
  assert.equal(update.card.schema, '2.0')
  assert.deepEqual(update.card.config, { update_multi: true, width_mode: 'default' })
  assert.equal(update.card.open_ids, undefined, 'Card 2.0 update no longer carries open_ids')
  assert.equal(update.card.elements, undefined, 'Card 2.0 elements live in body.elements')
  assert.equal(update.card.header.template, 'grey')
  assert.equal(update.card.header.title.content, '[Superagent needs a human] demo')
  const updatedElements = update.card.body.elements
  assert.equal(updatedElements.length, 1, 'the legacy answered card becomes the same button-less receipt')
  assert.equal(updatedElements[0].tag, 'markdown')
  assert.equal(updatedElements[0].content, '**Selected:** Act on the suggestion (01-first)',
    'the legacy receipt keeps the answered item context and the label the person actually clicked')
  const updatedSerialized = JSON.stringify(update.card)
  for (const gone of ['button', 'disabled', 'behaviors', 'column_set', '✓', 'Operator:', 'Card Operator',
    OPERATOR, 'Decline', 'Hold', 'full ', 'buttons are disabled']) {
    assert.equal(updatedSerialized.includes(gone), false, `the legacy receipt never keeps ${gone}`)
  }

  await waitFor(async () => {
    const state = await readState()
    const consumed = state.cardActions[actionId].consumed
    return consumed?.injected === true && consumed?.cardUpdated === true
  }, 'the legacy consumed action mapping')
})

test('a duplicated callback and a reconnect replay never inject twice; Host dispose stops the consumer', async () => {
  const state = await readState()
  const actionId = Object.keys(state.cardActions).find(id => state.cardActions[id].consumed?.injected === true)
  assert.ok(actionId, 'the first test recorded one injected action')
  assert.equal((await controllerChoiceMessages(actionId)).length, 1)

  // Duplicate the same NDJSON line: the persisted actionId / event_id claim
  // ignores it and never calls the controller prompt or the card update again.
  const apiUpdatesBefore = (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').length
  const sendsBefore = (await postSends()).length
  const cardsBefore = (await cardSends()).length
  await appendFile(eventsFile, `${JSON.stringify(callbackEvent(actionId))}\n`, 'utf8')
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal((await controllerChoiceMessages(actionId)).length, 1, 'a repeated callback does not inject again')
  assert.equal(
    (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').length,
    apiUpdatesBefore,
    'a repeated callback does not update the card again',
  )
  assert.equal((await postSends()).length, sendsBefore, 'a repeated callback does not send a detail message')
  assert.equal((await cardSends()).length, cardsBefore, 'a repeated callback does not send a detail card')

  // Kill the persistent consumer child: the Host reconnects with backoff and
  // the fake executable replays its whole events file on the new attempt.
  const startsBefore = await lineCount(consumeStartsFile)
  const pidBefore = Number((await readText(consumePidFile)).trim())
  assert.ok(pidBefore > 0)
  process.kill(pidBefore, 'SIGTERM')
  await waitFor(async () => (await lineCount(consumeStartsFile)) > startsBefore, 'the reconnected consumer start')
  await waitFor(() => consumer.isReady(), 'the reconnected consumer ready marker')
  await new Promise(resolve => setTimeout(resolve, 600))

  assert.equal((await controllerChoiceMessages(actionId)).length, 1, 'a reconnect replay does not inject again')
  assert.equal(
    (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').length,
    apiUpdatesBefore,
    'a reconnect replay does not update the card again',
  )
  assert.equal((await postSends()).length, sendsBefore, 'a reconnect replay does not send the detail again')
  assert.equal((await cardSends()).length, cardsBefore, 'a reconnect replay does not send the detail card again')
  const consumed = (await readState()).cardActions[actionId].consumed
  assert.equal(consumed?.injected, true)

  // Host dispose runs the plugin effect cleanup: the persistent child stops.
  const runningPid = Number((await readText(consumePidFile)).trim())
  await host.close()
  host = undefined
  await waitFor(() => {
    try {
      process.kill(runningPid, 0)
      return false
    } catch {
      return true
    }
  }, 'the card callback consumer child stopped on Host dispose', 8_000)
  assert.equal(consumer.state().stopped, true)
})
