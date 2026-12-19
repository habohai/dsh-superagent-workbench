import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import { settleWorkspaceRepairRequest } from '../src/repair-command.js'
import type { WorkspaceRepairDeps } from '../src/repair-command.js'
import {
  REPAIR_SETTLE_NOTIFICATION_MARKER,
  REPAIR_SETTLE_NOTIFICATION_REQUEST_PREFIX,
  buildRepairSettleNotificationPrompt,
  createRepairSettlementNotifier,
  repairSettleNotificationKey,
  repairSettleNotificationStatePath,
} from '../src/planning-wakeup.js'
import { PORTFOLIO_CONTROLLER_ACTIONS } from '../src/portfolio-controller.js'
import {
  PORTFOLIO_REPAIR_LEDGER_ACTION,
  repairRequestLedgerSummary,
  selectRepairLedgerRequests,
} from '../src/portfolio-controller-tools.js'
import type { RepairRequest, RepairRequestState } from '../src/repair-requests.js'

const WORKSPACE = '/ws/repair-notify'
const PLANNING_SESSION = 'planning-session'
const CONTROLLER_SESSION = 'controller-session'
const NOW = Date.parse('2026-12-19T08:00:00.000Z')

function request(overrides: Partial<RepairRequest> & { id: string }): RepairRequest {
  return {
    workspace: WORKSPACE,
    feature: 'demo',
    task: 'demo/01',
    kind: 'ticket',
    risk: 'routine',
    status: 'open',
    phenomenon: 'The acceptance contradicts the spec.',
    evidence: '.scratch/demo/issues/01.md line 12',
    suggestion: 'Reconcile the acceptance with the spec.',
    createdAt: '2026-12-19T06:00:00.000Z',
    requestedBy: CONTROLLER_SESSION,
    ...overrides,
  }
}

function ledger(...requests: RepairRequest[]): RepairRequestState {
  return {
    version: 1,
    requests: Object.fromEntries(requests.map(entry => [entry.id, entry])),
  }
}

function planningAgent(): Agent {
  return { id: PLANNING_SESSION } as unknown as Agent
}

/** Serialize the settle write the way `RepairRequestStore.run` does. */
function settleDeps(
  state: RepairRequestState,
  notifySettled?: (request: RepairRequest) => Promise<unknown>,
): WorkspaceRepairDeps {
  let tail: Promise<unknown> = Promise.resolve()
  return {
    tasks: {
      async needYou() {
        return { workspace: WORKSPACE, tasks: [] }
      },
    },
    workspace: {
      async requireBoundMain() {
        return {
          workspace: {
            root: WORKSPACE,
            planningSessionId: PLANNING_SESSION,
          },
        }
      },
    },
    repairRequests: {
      async read() {
        return state
      },
      run<T>(mutate: (current: RepairRequestState) => Promise<T>): Promise<T> {
        const next = tail.then(() => mutate(state))
        tail = next.then(() => undefined, () => undefined)
        return next
      },
    },
    ...(notifySettled === undefined ? {} : { notifySettled }),
  } as unknown as WorkspaceRepairDeps
}

function promptText(request: SessionPromptRequest): string {
  return request.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('')
}

function promptJson(text: string): Record<string, unknown> {
  const line = text.split('\n').find(row => row.startsWith(REPAIR_SETTLE_NOTIFICATION_REQUEST_PREFIX))
  assert.ok(line !== undefined, 'the notification carries the machine-readable request line')
  return JSON.parse(line.slice(REPAIR_SETTLE_NOTIFICATION_REQUEST_PREFIX.length)) as Record<string, unknown>
}

async function withHome<T>(label: string, run: () => Promise<T>): Promise<T> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  process.env.DSH_HOME = home
  try {
    return await run()
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

async function readJournal(): Promise<{
  version: number
  notifications: Record<string, {
    requestId: string
    status: string
    attempts: number
    notifiedAt?: string
    lastError?: string
    [key: string]: unknown
  }>
}> {
  return JSON.parse(await readFile(repairSettleNotificationStatePath(), 'utf8')) as never
}

test('the reverse notification names requestId, feature/task, settled status, resolution and reference', () => {
  const text = buildRepairSettleNotificationPrompt({
    requestId: 'req-1',
    workspace: WORKSPACE,
    feature: 'demo',
    task: 'demo/01',
    status: 'accepted',
    resolution: 'Rewrote the acceptance\nand linked the spec.',
    reference: 'commit abc123',
    settledAt: '2026-12-19T07:00:00.000Z',
  })

  const lines = text.split('\n')
  assert.equal(lines[0], REPAIR_SETTLE_NOTIFICATION_MARKER)
  assert.ok(lines[1]?.startsWith(REPAIR_SETTLE_NOTIFICATION_REQUEST_PREFIX))
  const parsed = promptJson(text)
  assert.equal(parsed.requestId, 'req-1')
  assert.equal(parsed.workspace, WORKSPACE)
  assert.equal(parsed.feature, 'demo')
  assert.equal(parsed.task, 'demo/01')
  assert.equal(parsed.status, 'accepted')
  assert.equal(parsed.resolution, 'Rewrote the acceptance\nand linked the spec.')
  assert.equal(parsed.reference, 'commit abc123')
  assert.equal(parsed.settledAt, '2026-12-19T07:00:00.000Z')

  // The human-readable lines carry the same facts on one line each.
  assert.match(text, /Repair request req-1 for demo \/ demo\/01 was settled as accepted/u)
  assert.match(text, /Resolution: Rewrote the acceptance and linked the spec\./u)
  assert.match(text, /Reference: commit abc123/u)
  assert.equal(text.endsWith('\n'), true)
})

test('a settle notifies the controller once; repeated or concurrent settle never re-notifies', async () => {
  await withHome('repair-settle-notify-once', async () => {
    const state = ledger(request({ id: 'open-1' }))
    const prompts: SessionPromptRequest[] = []
    const warnings: string[] = []
    const notifier = createRepairSettlementNotifier({
      controller: { read: async () => ({ controller: { sessionId: CONTROLLER_SESSION } }) },
      prompt: async (request_) => {
        prompts.push(request_)
        return { accepted: true }
      },
      warn: (message) => {
        warnings.push(message)
      },
    })
    const deps = settleDeps(state, settled => notifier.notifySettled(settled))

    // Two concurrent settles of the same open request: only one writes the
    // terminal state and only one notification leaves the Host.
    const results = await Promise.allSettled([
      settleWorkspaceRepairRequest(deps, {
        agent: planningAgent(),
        requestId: 'open-1',
        status: 'accepted',
        resolution: 'Applied the acceptance fix.',
        reference: 'commit abc123',
        now: NOW,
      }),
      settleWorkspaceRepairRequest(deps, {
        agent: planningAgent(),
        requestId: 'open-1',
        status: 'accepted',
        resolution: 'Try to settle concurrently.',
        now: NOW,
      }),
    ])
    assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected'])
    assert.equal(state.requests['open-1']?.status, 'accepted')
    assert.equal(prompts.length, 1, 'concurrent settle notifies once')

    const sent = prompts[0]
    assert.ok(sent !== undefined)
    assert.equal(sent.sessionId, CONTROLLER_SESSION)
    assert.equal(sent.mode, 'queue')
    const text = promptText(sent)
    assert.match(text, /^SUPERAGENT_REPAIR_SETTLED\n/u)
    const parsed = promptJson(text)
    assert.equal(parsed.requestId, 'open-1')
    assert.equal(parsed.feature, 'demo')
    assert.equal(parsed.task, 'demo/01')
    assert.equal(parsed.status, 'accepted')
    assert.equal(parsed.resolution, 'Applied the acceptance fix.')
    assert.equal(parsed.reference, 'commit abc123')

    // A repeated settle of the same terminal state is refused and does not
    // notify again; neither does an attempted terminal-state conversion.
    await assert.rejects(
      settleWorkspaceRepairRequest(deps, {
        agent: planningAgent(),
        requestId: 'open-1',
        status: 'accepted',
        resolution: 'Second settle.',
      }),
      /already accepted/u,
    )
    await assert.rejects(
      settleWorkspaceRepairRequest(deps, {
        agent: planningAgent(),
        requestId: 'open-1',
        status: 'rejected',
        resolution: 'Try to convert the terminal state.',
      }),
      /already accepted/u,
    )
    assert.equal(prompts.length, 1, 'a terminal request never notifies again')
    assert.equal(state.requests['open-1']?.resolution, 'Applied the acceptance fix.')

    const duplicate = await notifier.notifySettled(state.requests['open-1'] as RepairRequest)
    assert.equal(duplicate.kind, 'duplicate')
    assert.equal(prompts.length, 1, 'the dedupe key is the requestId plus its terminal status')
    assert.deepEqual(warnings, [])

    const journal = await readJournal()
    const entry = journal.notifications[repairSettleNotificationKey('open-1', 'accepted')]
    assert.ok(entry !== undefined)
    assert.equal(entry.attempts, 1)
    assert.equal(typeof entry.notifiedAt, 'string')
  })
})

test('a failed notification does not fail the settle; it is journaled, logged and retried once', async () => {
  await withHome('repair-settle-notify-fail', async () => {
    const state = ledger(request({ id: 'open-1' }))
    let fail = true
    const prompts: SessionPromptRequest[] = []
    const warnings: string[] = []
    const notifier = createRepairSettlementNotifier({
      controller: { read: async () => ({ controller: { sessionId: CONTROLLER_SESSION } }) },
      prompt: async (request_) => {
        prompts.push(request_)
        if (fail) throw new Error('simulated prompt outage')
        return { accepted: true }
      },
      warn: (message) => {
        warnings.push(message)
      },
    })
    const deps = settleDeps(state, settled => notifier.notifySettled(settled))

    const settled = await settleWorkspaceRepairRequest(deps, {
      agent: planningAgent(),
      requestId: 'open-1',
      status: 'accepted',
      resolution: 'Applied the acceptance fix.',
      reference: 'commit abc123',
      now: NOW,
    })
    // The settle wrote first and stays successful even though the prompt failed.
    assert.equal(settled.status, 'accepted')
    assert.equal(settled.settledBy, PLANNING_SESSION)
    assert.equal(state.requests['open-1']?.status, 'accepted')
    assert.equal(prompts.length, 1)

    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /open-1/u)
    assert.match(warnings[0] ?? '', /simulated prompt outage/u)

    const key = repairSettleNotificationKey('open-1', 'accepted')
    const failedJournal = await readJournal()
    const failedEntry = failedJournal.notifications[key]
    assert.ok(failedEntry !== undefined)
    assert.equal(failedEntry.attempts, 1)
    assert.equal(failedEntry.notifiedAt, undefined)
    assert.match(failedEntry.lastError ?? '', /simulated prompt outage/u)
    assert.equal(typeof failedEntry.lastAttemptAt, 'string')

    // The retry delivers exactly once and clears the readable error.
    fail = false
    const retried = await notifier.retryPending()
    assert.deepEqual(retried.map(outcome => outcome.kind), ['notified'])
    assert.equal(prompts.length, 2)
    const deliveredJournal = await readJournal()
    const delivered = deliveredJournal.notifications[key]
    assert.ok(delivered !== undefined)
    assert.equal(delivered.attempts, 2)
    assert.equal(typeof delivered.notifiedAt, 'string')
    assert.equal(delivered.lastError, undefined)

    assert.deepEqual(await notifier.retryPending(), [])
    assert.equal(prompts.length, 2, 'an already delivered terminal state is never notified again')

    // A repeated settle after the failed notification is still refused and
    // never produces another prompt.
    await assert.rejects(
      settleWorkspaceRepairRequest(deps, {
        agent: planningAgent(),
        requestId: 'open-1',
        status: 'accepted',
        resolution: 'Try again.',
      }),
      /already accepted/u,
    )
    assert.equal(prompts.length, 2)
  })
})

test('a later settle drains an earlier failed notification and delivers both once', async () => {
  await withHome('repair-settle-notify-drain', async () => {
    const state = ledger(
      request({ id: 'open-1', task: 'demo/01' }),
      request({ id: 'open-2', task: 'demo/02' }),
    )
    let fail = true
    const prompts: SessionPromptRequest[] = []
    const warnings: string[] = []
    const notifier = createRepairSettlementNotifier({
      controller: { read: async () => ({ controller: { sessionId: CONTROLLER_SESSION } }) },
      prompt: async (request_) => {
        prompts.push(request_)
        if (fail) throw new Error('simulated prompt outage')
        return { accepted: true }
      },
      warn: (message) => {
        warnings.push(message)
      },
    })
    const deps = settleDeps(state, settled => notifier.notifySettled(settled))

    await settleWorkspaceRepairRequest(deps, {
      agent: planningAgent(),
      requestId: 'open-1',
      status: 'accepted',
      resolution: 'First request handled.',
      now: NOW,
    })
    assert.equal(prompts.length, 1)
    assert.equal(warnings.length, 1)

    // The next settle succeeds in the ledger and drains the earlier failure
    // as part of its delivery pass.
    fail = false
    await settleWorkspaceRepairRequest(deps, {
      agent: planningAgent(),
      requestId: 'open-2',
      status: 'rejected',
      resolution: 'Second request is not applicable.',
      now: NOW + 1000,
    })
    assert.equal(prompts.length, 3)
    const texts = prompts.map(promptText)
    assert.ok(texts.some(text => text.includes('open-1') && text.includes('accepted')))
    assert.ok(texts.some(text => text.includes('open-2') && text.includes('rejected')))

    const journal = await readJournal()
    assert.equal(typeof journal.notifications[repairSettleNotificationKey('open-1', 'accepted')]?.notifiedAt, 'string')
    assert.equal(typeof journal.notifications[repairSettleNotificationKey('open-2', 'rejected')]?.notifiedAt, 'string')
    assert.deepEqual(await notifier.retryPending(), [])
    assert.equal(prompts.length, 3)
  })
})

test('a missing controller Session is a readable, retried failure rather than a lost notification', async () => {
  await withHome('repair-settle-notify-no-controller', async () => {
    let controllerSessionId: string | undefined
    const prompts: SessionPromptRequest[] = []
    const warnings: string[] = []
    const notifier = createRepairSettlementNotifier({
      controller: {
        read: async () => (
          controllerSessionId === undefined
            ? {}
            : { controller: { sessionId: controllerSessionId } }
        ),
      },
      prompt: async (request_) => {
        prompts.push(request_)
        return { accepted: true }
      },
      warn: (message) => {
        warnings.push(message)
      },
    })

    const settled: RepairRequest = request({ id: 'open-1' })
    const outcome = await notifier.notifySettled(settled)
    assert.equal(outcome.kind, 'failed')
    assert.match(outcome.error ?? '', /no Portfolio Controller Session is recorded/u)
    assert.equal(prompts.length, 0)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /no Portfolio Controller Session is recorded/u)

    controllerSessionId = CONTROLLER_SESSION
    const retried = await notifier.retryPending()
    assert.deepEqual(retried.map(result => result.kind), ['notified'])
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0]?.sessionId, CONTROLLER_SESSION)
  })
})

test('the read-only ledger selector filters by workspace and status and orders newest first', () => {
  const requests = [
    request({ id: 'open-old', createdAt: '2026-12-19T01:00:00.000Z' }),
    request({ id: 'accepted-new', status: 'accepted', createdAt: '2026-12-19T03:00:00.000Z' }),
    request({ id: 'accepted-old', status: 'accepted', createdAt: '2026-12-19T02:00:00.000Z' }),
    request({ id: 'other-ws', workspace: '/ws/other', status: 'accepted', createdAt: '2026-12-19T04:00:00.000Z' }),
    request({ id: 'rejected', status: 'rejected', createdAt: '2026-12-19T05:00:00.000Z' }),
  ]

  assert.deepEqual(
    selectRepairLedgerRequests(requests, { status: 'accepted' }).map(entry => entry.id),
    ['other-ws', 'accepted-new', 'accepted-old'],
    'newest createdAt first, ties by id',
  )
  assert.deepEqual(
    selectRepairLedgerRequests(requests, { workspace: WORKSPACE, status: 'accepted' }).map(entry => entry.id),
    ['accepted-new', 'accepted-old'],
  )
  assert.deepEqual(
    selectRepairLedgerRequests(requests, { workspace: WORKSPACE }).map(entry => entry.id),
    ['rejected', 'accepted-new', 'accepted-old', 'open-old'],
  )
  assert.equal(
    repairRequestLedgerSummary(requests),
    '5 repair request(s): 1 open, 3 accepted, 1 rejected, 0 stale.',
  )
  assert.equal(PORTFOLIO_REPAIR_LEDGER_ACTION, 'repair_requests')
  assert.ok(
    (PORTFOLIO_CONTROLLER_ACTIONS as readonly string[]).includes(PORTFOLIO_REPAIR_LEDGER_ACTION),
    'the controller action allowlist admits the read-only ledger action',
  )
})
