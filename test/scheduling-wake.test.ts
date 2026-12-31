import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  SchedulingWakeStore,
  absorbTicketFrontier,
  createSchedulingWakeTicker,
  DEFAULT_TASK_TEST_ENVIRONMENT,
  deriveTaskPlanFromTicket,
  deriveTaskPlanFromTicketFile,
  diffSchedulingSnapshots,
  notifySchedulingWake,
  readSchedulingGraphSnapshot,
  registerSchedulingWakeWaiter,
  schedulingWakeKey,
  schedulingWakeStatePath,
  schedulingWakeWaiterCount,
  ticketSectionItems,
  ticketWriteScopePaths,
} from '../src/scheduling-wake.js'
import { normalizeTaskPacketTools } from '../src/task-packet-operations.js'
import type { SchedulingGraphSnapshot, SchedulingWakeClock } from '../src/scheduling-wake.js'
import type { TaskView } from '../src/task-operations.js'

/** A manual clock: timers fire only when the test advances time. */
class FakeClock implements SchedulingWakeClock {
  private time = 0
  private nextId = 1
  private readonly timers = new Map<number, { at: number; handler: () => void }>()

  setTimeout(handler: () => void, ms: number): unknown {
    const id = this.nextId++
    this.timers.set(id, { at: this.time + ms, handler })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number)
  }

  /** Advance time, firing every due timer and letting its async work settle. */
  async advance(ms: number): Promise<void> {
    this.time += ms
    let fired = true
    while (fired) {
      fired = false
      for (const [id, timer] of [...this.timers.entries()].sort((left, right) => left[1].at - right[1].at)) {
        if (timer.at > this.time) continue
        this.timers.delete(id)
        timer.handler()
        fired = true
      }
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }
}

/** One ticket view with only the fields the graph snapshot reads. */
function ticketView(id: string, overrides: Partial<TaskView> = {}): TaskView {
  const number = id.split('/')[1] ?? '01'
  return {
    id,
    feature: 'demo',
    number,
    title: `Task ${number}`,
    file: `.scratch/demo/issues/${number}-task.md`,
    execution: 'pending',
    worker: 'none',
    reportsSummary: 'none',
    blockedBy: '',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'ready',
    ready: true,
    reasons: [],
    errors: [],
    stage: 'idle',
    ...overrides,
  }
}

const CLEAN_TICKET = `# 07: Absorb the widget ticket

**What to build:** Add the sidebar widget and its test.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** pending
**Worker:** none
**Reports:** none

**写范围：** \`src/widget.ts\`、\`test/widget.test.ts\`、\`docs/detail/runs.md\`(+。\`.en.md\`)。\`workspace-dispatch.md\` 不用改。

## 验收

- [ ] The widget is rendered from the new module
- [ ] A test covers the new module

## Executions

<!-- Execution reports append below this line. -->
`

test('wake records are idempotent per key and survive a new store instance (restart)', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'scheduling-wake-store-'))
  const file = join(directory, 'scheduling-wakes.json')
  const key = schedulingWakeKey('/ws', 'demo')
  try {
    const store = new SchedulingWakeStore(file)
    const first = await store.record({ workspace: '/ws', feature: 'demo', at: '2026-12-22T10:00:00.000Z' })
    const second = await store.record({
      workspace: '/ws',
      feature: 'demo',
      at: '2026-12-22T10:00:01.000Z',
      changes: [{ kind: 'ticket-added', task: 'demo/07', detail: 'demo/07 was added' }],
    })

    assert.equal(first.revision, 1)
    assert.equal(second.revision, 2, 'a repeated write advances the one record')
    const state = await store.read()
    assert.equal(Object.keys(state.wakes).length, 1, 'the same key keeps exactly one record')
    assert.equal(state.wakes[key]?.revision, 2)

    // A simulated Host restart re-reads the file and still sees the unhandled wake.
    const restarted = new SchedulingWakeStore(file)
    const pending = await restarted.pending(key)
    assert.ok(pending, 'the unhandled wake is still pending after the restart')
    assert.equal(pending.revision, 2)
    assert.equal(pending.changes[0]?.kind, 'ticket-added')

    await restarted.consume(key, 2)
    assert.equal(await restarted.pending(key), undefined, 'a consumed revision is no longer a wake')
    await restarted.consume(key, 1)
    assert.equal((await restarted.readRecord(key))?.consumedRevision, 2, 'consume only moves forward')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a corrupt wake sidecar is a readable error, never a silent reset', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'scheduling-wake-corrupt-'))
  const file = join(directory, 'scheduling-wakes.json')
  try {
    await writeFile(file, '{not json', 'utf8')
    const store = new SchedulingWakeStore(file)
    await assert.rejects(store.read(), /not valid JSON/u)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('notifySchedulingWake only records while a live run of the same key is registered', async () => {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'scheduling-wake-notify-'))
  process.env.DSH_HOME = home
  try {
    notifySchedulingWake({ workspace: '/ws', feature: 'demo', task: 'demo/07', change: 'ticket-added' })
    // Give the fire-and-forget write a turn; with no waiter nothing was queued.
    await new Promise<void>(resolve => setImmediate(resolve))
    const store = new SchedulingWakeStore(schedulingWakeStatePath())
    assert.equal(await store.readRecord(schedulingWakeKey('/ws', 'demo')), undefined,
      'no live run means no wake sidecar write')

    const release = registerSchedulingWakeWaiter({ workspace: '/ws', feature: 'demo' })
    assert.equal(schedulingWakeWaiterCount('/ws', 'demo'), 1)
    notifySchedulingWake({ workspace: '/ws', feature: 'demo', task: 'demo/07', change: 'ticket-added' })
    notifySchedulingWake({ workspace: '/ws', feature: 'demo', task: 'demo/07', change: 'ticket-finalised' })

    let record = await store.readRecord(schedulingWakeKey('/ws', 'demo'))
    // The two notifySchedulingWake writes are fire-and-forget filesystem
    // operations: a fixed number of setImmediate turns is not a time bound
    // under load. Poll against a wall-clock deadline instead of asserting on
    // how many event-loop turns the fs I/O happened to take.
    const deadline = Date.now() + 5_000
    while ((record?.revision ?? 0) < 2 && Date.now() < deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 5))
      record = await store.readRecord(schedulingWakeKey('/ws', 'demo'))
    }
    assert.equal(record?.revision, 2, 'both writes reached the one record')
    assert.equal((await store.read()).wakes[schedulingWakeKey('/ws', 'demo')]?.changes.length, 2)

    release()
    assert.equal(schedulingWakeWaiterCount('/ws', 'demo'), 0)
    notifySchedulingWake({ workspace: '/ws', feature: 'demo', task: 'demo/07', change: 'ticket-state' })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal((await store.readRecord(schedulingWakeKey('/ws', 'demo')))?.revision, 2,
      'an unregistered key records nothing')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    // A fire-and-forget write may still be renaming its temporary file.
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    await rm(home, { recursive: true, force: true }).catch(() => undefined)
  }
})

test('the derived-graph diff reports every ticket change kind, including spec Depends on', async () => {
  const base: SchedulingGraphSnapshot = {
    tickets: [
      { id: 'demo/01', execution: 'pending', blockedBy: '' },
      { id: 'demo/02', execution: 'draft', blockedBy: '' },
      { id: 'demo/03', execution: 'pending', blockedBy: '01' },
    ],
    dependsOn: [],
    dependencyProblems: [],
  }

  const added = diffSchedulingSnapshots(base, {
    ...base,
    tickets: [...base.tickets, { id: 'demo/04', execution: 'pending', blockedBy: '' }],
  })
  assert.deepEqual(added.map(change => change.kind), ['ticket-added'])
  assert.equal(added[0]?.task, 'demo/04')

  const removed = diffSchedulingSnapshots(base, {
    ...base,
    tickets: base.tickets.filter(ticket => ticket.id !== 'demo/01'),
  })
  assert.deepEqual(removed.map(change => change.kind), ['ticket-removed'])

  const finalised = diffSchedulingSnapshots(base, {
    ...base,
    tickets: base.tickets.map(ticket => ticket.id === 'demo/02' ? { ...ticket, execution: 'pending' } : ticket),
  })
  assert.deepEqual(finalised.map(change => change.kind), ['ticket-finalised'])

  const returned = diffSchedulingSnapshots(base, {
    ...base,
    tickets: base.tickets.map(ticket => ticket.id === 'demo/01' ? { ...ticket, execution: 'draft' } : ticket),
  })
  assert.deepEqual(returned.map(change => change.kind), ['ticket-draft'])

  const state = diffSchedulingSnapshots(base, {
    ...base,
    tickets: base.tickets.map(ticket => ticket.id === 'demo/03' ? { ...ticket, execution: 'blocked' } : ticket),
  })
  assert.deepEqual(state.map(change => change.kind), ['ticket-state'])

  const blockers = diffSchedulingSnapshots(base, {
    ...base,
    tickets: base.tickets.map(ticket => ticket.id === 'demo/03' ? { ...ticket, blockedBy: '02' } : ticket),
  })
  assert.deepEqual(blockers.map(change => change.kind), ['ticket-blockers'],
    'adding a Blocked by edge writes a wake like every other ticket change')

  const cancelled = diffSchedulingSnapshots(base, {
    ...base,
    tickets: base.tickets.map(ticket => ticket.id === 'demo/03' ? { ...ticket, execution: 'dropped' } : ticket),
  })
  assert.deepEqual(cancelled.map(change => change.kind), ['ticket-cancelled'],
    'a cancelled (dropped) ticket is its own wake kind so an in-flight run re-reads the graph')

  const reverted = diffSchedulingSnapshots(base, {
    ...base,
    tickets: base.tickets.map(ticket => ticket.id === 'demo/03' ? { ...ticket, execution: 'draft' } : ticket),
  })
  assert.deepEqual(reverted.map(change => change.kind), ['ticket-draft'],
    'returning a finalised ticket to draft writes a wake too')

  const dependencies = diffSchedulingSnapshots(base, { ...base, dependsOn: ['ui-gaps'] })
  assert.deepEqual(dependencies.map(change => change.kind), ['feature-dependencies'])

  assert.deepEqual(diffSchedulingSnapshots(base, { ...base }), [],
    'an unchanged graph produces no wake and no dispatch work')
})

test('readSchedulingGraphSnapshot re-derives the ticket graph and spec Depends on without a cache', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scheduling-wake-graph-'))
  try {
    await mkdir(join(root, '.scratch', 'demo', 'issues'), { recursive: true })
    const spec = join(root, '.scratch', 'demo', 'spec.md')
    await writeFile(spec, '# demo\n\n**Depends on:** none\n', 'utf8')
    const tasks = [
      ticketView('demo/02', { execution: 'draft' }),
      ticketView('demo/01'),
    ]
    const first = await readSchedulingGraphSnapshot({ root, feature: 'demo', tasks })
    assert.deepEqual(first.tickets.map(ticket => ticket.id), ['demo/01', 'demo/02'])
    assert.deepEqual(first.dependsOn, [])

    await writeFile(spec, '# demo\n\n**Depends on:** ui-gaps\n', 'utf8')
    const second = await readSchedulingGraphSnapshot({
      root,
      feature: 'demo',
      tasks: tasks.map(task => task.id === 'demo/02' ? { ...task, execution: 'pending' } : task),
    })
    assert.deepEqual(second.dependsOn, ['ui-gaps'])
    const changes = diffSchedulingSnapshots(first, second)
    assert.deepEqual(changes.map(change => change.kind).sort(), ['feature-dependencies', 'ticket-finalised'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('deriveTaskPlanFromTicket builds goal, acceptance and per-repository writes from the ticket text', () => {
  const derived = deriveTaskPlanFromTicket({
    feature: 'demo',
    taskId: 'demo/07',
    title: 'fallback title',
    content: CLEAN_TICKET,
    repoSlots: ['dsh-superagent-workbench'],
  })

  assert.equal(derived.kind, 'plan')
  if (derived.kind !== 'plan') return
  assert.match(derived.plan.goal, /^Absorb the widget ticket/u)
  assert.match(derived.plan.goal, /Add the sidebar widget and its test\./u)
  assert.deepEqual(derived.plan.acceptance, [
    'The widget is rendered from the new module',
    'A test covers the new module',
  ])
  assert.equal(derived.plan.task, 'demo/07')
  assert.deepEqual(derived.plan.repos.map(repo => repo.repo), ['dsh-superagent-workbench'])
  assert.deepEqual(derived.plan.repos[0]?.writablePaths, [
    'docs/detail/runs.md',
    'src/widget.ts',
    'test/widget.test.ts',
  ])
  assert.equal(
    derived.plan.repos[0]?.testEnvironment,
    'Run the repository\'s configured verification command (for example the package test/build '
      + 'scripts) and record the exact commands and results in the Report.',
    'without a setup the derived testEnvironment is byte-for-byte the old default',
  )
  assert.deepEqual(
    derived.plan.permissions.tools,
    ['read', 'write', 'bash', 'glob', 'grep', 'edit'],
    'the derived write plan keeps the existing tools and includes edit by default',
  )
  assert.ok(derived.plan.permissions.writeBoundary.length > 0)
  assert.ok(derived.plan.nonGoals.length > 0)
})

test('normalizeTaskPacketTools adds only edit to non-read-only plans that already grant file writes', () => {
  assert.deepEqual(
    normalizeTaskPacketTools(['read', 'write', 'bash'], false),
    ['read', 'write', 'bash', 'edit'],
    'a write Task plan carrying write/bash gains edit and no other tool',
  )
  assert.deepEqual(
    normalizeTaskPacketTools(['read', 'write'], false),
    ['read', 'write', 'edit'],
    'write alone already grants file writes',
  )
  assert.deepEqual(
    normalizeTaskPacketTools(['read', 'bash'], false),
    ['read', 'bash', 'edit'],
    'bash alone already grants file writes',
  )
  assert.deepEqual(
    normalizeTaskPacketTools(['read', 'edit', 'write', 'bash'], false),
    ['read', 'edit', 'write', 'bash'],
    'an existing edit is never duplicated or moved',
  )
  assert.deepEqual(
    normalizeTaskPacketTools(['read', 'glob', 'grep'], false),
    ['read', 'glob', 'grep'],
    'a non-read-only plan without any file-write tool is not widened',
  )
  assert.deepEqual(
    normalizeTaskPacketTools(['read', 'glob', 'grep'], true),
    ['read', 'glob', 'grep'],
    'a read-only plan never gains edit or bash',
  )
  assert.deepEqual(
    normalizeTaskPacketTools(['read', 'write', 'bash'], true),
    ['read', 'write', 'bash'],
    'the read-only rule only declines to add tools; it never rewrites submitted permissions',
  )
})

test('a repo slot setup becomes the default testEnvironment with a task-worktree hint', () => {
  const setup = 'mise install\nuv venv .venv --python 3.9.25 && uv pip install -r requirements.txt'
  const derived = deriveTaskPlanFromTicket({
    feature: 'demo',
    taskId: 'demo/07',
    title: 'fallback title',
    content: CLEAN_TICKET,
    repoSlots: ['dsh-superagent-workbench'],
    setupByRepo: { 'dsh-superagent-workbench': setup },
  })

  assert.equal(derived.kind, 'plan')
  if (derived.kind !== 'plan') return
  const testEnvironment = derived.plan.repos[0]?.testEnvironment ?? ''
  assert.ok(testEnvironment.includes(setup), 'the confirmed setup text is carried verbatim')
  assert.match(testEnvironment, /this task worktree/i)
  assert.match(testEnvironment, /may deviate/i)
  assert.match(testEnvironment, /Report/u)
  assert.notEqual(testEnvironment, DEFAULT_TASK_TEST_ENVIRONMENT)
  assert.ok(testEnvironment.includes(DEFAULT_TASK_TEST_ENVIRONMENT))
})

test('a multi-line setup default testEnvironment text is complete', () => {
  const derived = deriveTaskPlanFromTicket({
    feature: 'demo',
    taskId: 'demo/07',
    title: 'fallback title',
    content: CLEAN_TICKET,
    repoSlots: ['dsh-superagent-workbench'],
    setupByRepo: { 'dsh-superagent-workbench': 'mise install\npnpm install' },
  })

  assert.equal(derived.kind, 'plan')
  if (derived.kind !== 'plan') return
  assert.equal(
    derived.plan.repos[0]?.testEnvironment,
    'Environment setup convention (run it in this task worktree): mise install\n'
      + 'pnpm install\n'
      + 'You may deviate from this setup, but explain why in the Report. '
      + DEFAULT_TASK_TEST_ENVIRONMENT,
    'multi-line setup text stays verbatim and the full deviation hint is kept',
  )
})

test('a single-line setup default testEnvironment keeps the full hint', () => {
  const derived = deriveTaskPlanFromTicket({
    feature: 'demo',
    taskId: 'demo/07',
    title: 'fallback title',
    content: CLEAN_TICKET,
    repoSlots: ['dsh-superagent-workbench'],
    setupByRepo: { 'dsh-superagent-workbench': 'mise install && pnpm install' },
  })

  assert.equal(derived.kind, 'plan')
  if (derived.kind !== 'plan') return
  assert.equal(
    derived.plan.repos[0]?.testEnvironment,
    'Environment setup convention (run it in this task worktree): mise install && pnpm install\n'
      + 'You may deviate from this setup, but explain why in the Report. '
      + DEFAULT_TASK_TEST_ENVIRONMENT,
  )
})

test('a repo slot without setup keeps the old default even when another slot has one', () => {
  const derived = deriveTaskPlanFromTicket({
    feature: 'demo',
    taskId: 'demo/07',
    title: 't',
    content: CLEAN_TICKET
      .replace('`src/widget.ts`', '`repo-a/src/widget.ts`')
      .replace('`test/widget.test.ts`', '`repo-a/test/widget.test.ts`')
      .replace('`docs/detail/runs.md`', '`repo-b/docs/detail/runs.md`'),
    repoSlots: ['repo-a', 'repo-b'],
    setupByRepo: { 'repo-a': 'mise install' },
  })

  assert.equal(derived.kind, 'plan')
  if (derived.kind !== 'plan') return
  assert.match(derived.plan.repos.find(repo => repo.repo === 'repo-a')?.testEnvironment ?? '', /mise install/u)
  assert.equal(
    derived.plan.repos.find(repo => repo.repo === 'repo-b')?.testEnvironment,
    DEFAULT_TASK_TEST_ENVIRONMENT,
  )
})

test('deriveTaskPlanFromTicketFile reads the repo slot setup from the Workspace verify-config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scheduling-wake-setup-'))
  try {
    await mkdir(join(root, '.scratch', 'demo', 'issues'), { recursive: true })
    await writeFile(join(root, '.scratch', 'demo', 'issues', '07-task.md'), CLEAN_TICKET, 'utf8')
    await writeFile(join(root, '.scratch', 'verify-config.json'), JSON.stringify({
      timing: 'each',
      repos: { 'dsh-superagent-workbench': { setup: 'mise install && pnpm install' } },
    }), 'utf8')

    const derived = await deriveTaskPlanFromTicketFile({
      root,
      feature: 'demo',
      task: { id: 'demo/07', title: '07', file: '.scratch/demo/issues/07-task.md' },
      repoSlots: ['dsh-superagent-workbench'],
    })
    assert.equal(derived.kind, 'plan')
    if (derived.kind !== 'plan') return
    assert.match(derived.plan.repos[0]?.testEnvironment ?? '', /mise install && pnpm install/u)

    await writeFile(join(root, '.scratch', 'verify-config.json'), '{ not valid JSON', 'utf8')
    const degraded = await deriveTaskPlanFromTicketFile({
      root,
      feature: 'demo',
      task: { id: 'demo/07', title: '07', file: '.scratch/demo/issues/07-task.md' },
      repoSlots: ['dsh-superagent-workbench'],
    })
    assert.equal(degraded.kind, 'plan')
    if (degraded.kind === 'plan') {
      assert.equal(degraded.plan.repos[0]?.testEnvironment, DEFAULT_TASK_TEST_ENVIRONMENT,
        'an invalid verify-config is a soft miss for the setup default')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('absorbTicketFrontier carries setup into plans when given the slot setup defaults', () => {
  const absorbed = absorbTicketFrontier({
    feature: 'demo',
    repoSlots: ['dsh-superagent-workbench'],
    setupByRepo: { 'dsh-superagent-workbench': 'pnpm install' },
    tickets: [{ id: 'demo/07', title: '07', execution: 'pending', content: CLEAN_TICKET, planned: false }],
  })
  assert.deepEqual(absorbed.waiting, [])
  assert.match(absorbed.planned[0]?.plan.repos[0]?.testEnvironment ?? '', /pnpm install/u)
  assert.match(absorbed.planned[0]?.plan.repos[0]?.testEnvironment ?? '', /this task worktree/i)
})

test('the write-scope parser ignores prose backticks that are not repository-relative paths', () => {
  assert.deepEqual(ticketWriteScopePaths(CLEAN_TICKET), [
    'src/widget.ts',
    'test/widget.test.ts',
    'docs/detail/runs.md',
  ])
  assert.deepEqual(ticketSectionItems(CLEAN_TICKET, ['验收']), [
    'The widget is rendered from the new module',
    'A test covers the new module',
  ])
})

test('a ticket without a write scope or acceptance section waits instead of guessing', () => {
  const noScope = CLEAN_TICKET.replace(/\*\*写范围：\*\*.*\n/u, '')
  const missingScope = deriveTaskPlanFromTicket({
    feature: 'demo',
    taskId: 'demo/07',
    title: 't',
    content: noScope,
    repoSlots: ['one'],
  })
  assert.equal(missingScope.kind, 'waiting')
  if (missingScope.kind === 'waiting') assert.equal(missingScope.reason, 'missing-write-scope')

  const noAcceptance = CLEAN_TICKET.replace(/## 验收[\s\S]*?## Executions/u, '## Executions')
  const missingAcceptance = deriveTaskPlanFromTicket({
    feature: 'demo',
    taskId: 'demo/07',
    title: 't',
    content: noAcceptance,
    repoSlots: ['one'],
  })
  assert.equal(missingAcceptance.kind, 'waiting')
  if (missingAcceptance.kind === 'waiting') assert.equal(missingAcceptance.reason, 'missing-acceptance')
})

test('acceptance criteria are read from ## 验收, ## Acceptance and a bold **验收** label', () => {
  const expected = [
    'The widget is rendered from the new module',
    'A test covers the new module',
  ]
  const forms: [string, string][] = [
    ['## 验收', CLEAN_TICKET],
    ['## Acceptance', CLEAN_TICKET.replace('## 验收', '## Acceptance')],
    ['**验收**', CLEAN_TICKET.replace('## 验收', '**验收**')],
    ['**验收：**', CLEAN_TICKET.replace('## 验收', '**验收：**')],
  ]
  for (const [heading, content] of forms) {
    assert.deepEqual(ticketSectionItems(content, ['验收', 'Acceptance']), expected, `${heading} returns the items`)
    const derived = deriveTaskPlanFromTicket({
      feature: 'demo',
      taskId: 'demo/07',
      title: 't',
      content,
      repoSlots: ['dsh-superagent-workbench'],
    })
    assert.equal(derived.kind, 'plan', `${heading} derives a plan`)
    if (derived.kind === 'plan') {
      assert.deepEqual(derived.plan.acceptance, expected, `${heading} reaches the Task Packet`)
    }
  }
})

test('a bold **验收** section stops at the ticket metadata that follows it', () => {
  const content = CLEAN_TICKET
    .replace('## 验收', '**验收**')
    .replace(
      '## Executions',
      '**Docs domain:** runs\n\n'
        + '**Blocked by:** None (can start immediately)\n\n'
        + '**Status:** ready-for-agent\n\n'
        + '- [ ] This metadata bullet is not an acceptance criterion\n\n'
        + '## Executions',
    )
  assert.deepEqual(ticketSectionItems(content, ['验收', 'Acceptance']), [
    'The widget is rendered from the new module',
    'A test covers the new module',
  ])

  const grouped = CLEAN_TICKET.replace('## 验收\n', '## 验收\n\n**功能**\n')
  assert.deepEqual(ticketSectionItems(grouped, ['验收', 'Acceptance']), [
    'The widget is rendered from the new module',
    'A test covers the new module',
  ], 'a ## 验收 section keeps its original bounds at the next ATX heading')
})

test('a ticket with a bold **验收** heading is absorbed and dispatched by the planning frontier', () => {
  const absorbed = absorbTicketFrontier({
    feature: 'demo',
    repoSlots: ['dsh-superagent-workbench'],
    tickets: [{
      id: 'demo/07',
      title: '07',
      execution: 'pending',
      content: CLEAN_TICKET.replace('## 验收', '**验收**'),
      planned: false,
    }],
  })
  assert.deepEqual(absorbed.planned.map(item => item.taskId), ['demo/07'])
  assert.deepEqual(absorbed.waiting, [])
  assert.deepEqual(absorbed.planned[0]?.plan.acceptance, [
    'The widget is rendered from the new module',
    'A test covers the new module',
  ])
})

test('an unsupported acceptance heading waits with a readable missing-acceptance message', () => {
  const missing = deriveTaskPlanFromTicket({
    feature: 'demo',
    taskId: 'demo/07',
    title: 't',
    content: CLEAN_TICKET.replace('## 验收', '### 验收'),
    repoSlots: ['dsh-superagent-workbench'],
  })
  assert.equal(missing.kind, 'waiting')
  if (missing.kind === 'waiting') {
    assert.equal(missing.reason, 'missing-acceptance')
    assert.match(missing.message, /## 验收/u)
    assert.match(missing.message, /## Acceptance/u)
    assert.match(missing.message, /\*\*验收\*\*/u)
    assert.match(missing.message, /acceptance criteria/u)
  }
})

test('a path that names no repository slot in a multi-repository Workspace waits as ambiguous', () => {
  const ambiguous = deriveTaskPlanFromTicket({
    feature: 'demo',
    taskId: 'demo/07',
    title: 't',
    content: CLEAN_TICKET,
    repoSlots: ['repo-a', 'repo-b'],
  })
  assert.equal(ambiguous.kind, 'waiting')
  if (ambiguous.kind === 'waiting') {
    assert.equal(ambiguous.reason, 'ambiguous-write-scope')
    assert.match(ambiguous.message, /src\/widget\.ts/u)
  }

  const explicit = deriveTaskPlanFromTicket({
    feature: 'demo',
    taskId: 'demo/07',
    title: 't',
    content: CLEAN_TICKET.replace('`src/widget.ts`', '`repo-a/src/widget.ts`')
      .replace('`test/widget.test.ts`', '`repo-a/test/widget.test.ts`')
      .replace('`docs/detail/runs.md`', '`repo-b/docs/detail/runs.md`'),
    repoSlots: ['repo-a', 'repo-b'],
  })
  assert.equal(explicit.kind, 'plan')
  if (explicit.kind === 'plan') {
    assert.deepEqual(explicit.plan.repos.map(repo => [repo.repo, repo.writablePaths]), [
      ['repo-a', ['src/widget.ts', 'test/widget.test.ts']],
      ['repo-b', ['docs/detail/runs.md']],
    ])
  }
})

test('absorbTicketFrontier plans clean out-of-plan tickets and holds unmappable ones as waiting', () => {
  const absorbed = absorbTicketFrontier({
    feature: 'demo',
    repoSlots: ['dsh-superagent-workbench'],
    tickets: [
      { id: 'demo/07', title: '07', execution: 'pending', content: CLEAN_TICKET, planned: false },
      {
        id: 'demo/08',
        title: '08',
        execution: 'pending',
        content: CLEAN_TICKET.replace(/\*\*写范围：\*\*.*\n/u, ''),
        planned: false,
      },
      { id: 'demo/09', title: '09', execution: 'pending', content: CLEAN_TICKET, planned: true },
    ],
  })
  assert.deepEqual(absorbed.planned.map(item => item.taskId), ['demo/07'])
  assert.deepEqual(absorbed.waiting.map(item => [item.taskId, item.reason]), [
    ['demo/08', 'missing-write-scope'],
  ])
  assert.match(absorbed.waiting[0]?.message ?? '', /no \*\*写范围/u)
})

test('the wake ticker re-polls on the configured interval and resolves once a poll absorbs work', async () => {
  const clock = new FakeClock()
  const polls: number[] = []
  let absorbed = false
  const ticker = createSchedulingWakeTicker({
    intervalMs: 1_000,
    clock,
    async poll() {
      polls.push(Date.now())
      return absorbed
    },
  })

  await clock.advance(999)
  assert.equal(polls.length, 0, 'nothing happens before the configured interval')

  await clock.advance(1)
  assert.equal(polls.length, 1, 'the first tick re-reads the graph')
  absorbed = true
  await clock.advance(1_000)
  assert.equal(await ticker.wake, 'wake')
  await clock.advance(5_000)
  assert.equal(polls.length, 2, 'a resolved ticker stops polling')
})

test('stopping the wake ticker clears its timer and drops later polls', async () => {
  const clock = new FakeClock()
  let polls = 0
  const ticker = createSchedulingWakeTicker({
    intervalMs: 500,
    clock,
    async poll() {
      polls += 1
      return false
    },
  })
  ticker.stop()
  await clock.advance(2_000)
  assert.equal(polls, 0)
})

test('a poll failure rejects the ticker instead of spinning', async () => {
  const clock = new FakeClock()
  const ticker = createSchedulingWakeTicker({
    intervalMs: 100,
    clock,
    async poll(): Promise<boolean> {
      throw new Error('graph unreadable')
    },
  })
  const rejection = assert.rejects(ticker.wake, /graph unreadable/u)
  await clock.advance(100)
  await rejection
})
