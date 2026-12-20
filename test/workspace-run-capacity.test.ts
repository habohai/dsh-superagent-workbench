import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { orchestratorScopes } from '../src/orchestrator.js'
import { GlobalWorkerCapacityLimiter, hostWorkerCapacity } from '../src/worker-capacity.js'
import { resolveRunCapacity } from '../src/workspace-run/lease-capacity.js'

const TREE_ROOT = 'tree-root'

interface CapacityWorld {
  ctx: Context
  /** Register a live agent into the tree (and return it). */
  live(id: string, root?: string): Agent
  /** Make a live agent the root of a second, independent subagent tree. */
  otherTreeRoot(id: string): Agent
  /** Change what `capacityOf` reports (DSH pool occupancy and limit). */
  observe(limit: number, running: number): void
  /** Make `capacityOf` throw as a broken Host service would. */
  breakCapacity(): void
  warnings: unknown[][]
}

/**
 * Minimal Host context for the pure capacity calculation: only the DSH
 * subagent service, live Agent lookup and logger are read. `rootOf` shares
 * one root per configured tree, exactly like the real per-tree capacity pool.
 */
function createWorld(initial: { limit: number; running: number }): CapacityWorld {
  let observed = initial
  let broken = false
  const liveAgents = new Map<string, Agent>()
  const roots = new Map<string, string>()
  const warnings: unknown[][] = []

  const agentOf = (id: string): Agent => {
    const existing = liveAgents.get(id)
    if (existing !== undefined) return existing
    const created = { id } as unknown as Agent
    liveAgents.set(id, created)
    return created
  }
  const rootIdOf = (candidate: Agent): string => roots.get(String(candidate.id)) ?? TREE_ROOT
  const rootAgentOf = (candidate: Agent): Agent => {
    const rootId = rootIdOf(candidate)
    if (rootId === String(candidate.id)) return candidate
    return agentOf(rootId)
  }
  agentOf(TREE_ROOT)

  const ctx = {
    subagents: {
      capacityOf: () => {
        if (broken) throw new Error('subagent service unavailable')
        return observed
      },
      rootOf: (candidate: Agent) => rootAgentOf(candidate),
    },
    agents: {
      get: (id: unknown) => liveAgents.get(String(id)),
    },
    logger: {
      warn: (...args: unknown[]) => {
        warnings.push(args)
      },
    },
  } as unknown as Context

  return {
    ctx,
    warnings,
    live(id, root) {
      const agent = agentOf(id)
      if (root !== undefined) roots.set(id, root)
      return agent
    },
    otherTreeRoot(id) {
      const agent = agentOf(id)
      roots.set(id, id)
      return agent
    },
    observe(limit, running) {
      broken = false
      observed = { limit, running }
    },
    breakCapacity() {
      broken = true
    },
  }
}

function registerScope(sessionId: string): void {
  orchestratorScopes.register({
    sessionId,
    workspace: '/workspace',
    feature: 'demo',
    grantId: `grant-${sessionId}`,
    authorizedBy: TREE_ROOT,
    name: `orchestrator-${sessionId}`.slice(0, 32),
    plan: [],
    startedAt: new Date().toISOString(),
    started: false,
  })
}

afterEach(() => {
  orchestratorScopes.clear()
})

test('a missing Host Worker limiter leaves only the configured cap and the DSH pool', () => {
  assert.equal(hostWorkerCapacity(), undefined, 'no Host limiter has been created in this test process yet')
  const world = createWorld({ limit: 9, running: 0 })
  const agent = world.live(TREE_ROOT)
  // No limiter yet: worker.globalMaxConcurrent has no snapshot to subtract, so
  // the configured cap is the only Worker-side bound.
  assert.equal(resolveRunCapacity(world.ctx, 4, agent), 4)
})

test('worker.maxConcurrent caps the Worker count', () => {
  const world = createWorld({ limit: 99, running: 0 })
  const agent = world.live(TREE_ROOT)
  assert.equal(resolveRunCapacity(world.ctx, 3, agent, { active: 0, limit: 6 }), 3)
})

test('active Workers are deducted from worker.globalMaxConcurrent', () => {
  const world = createWorld({ limit: 99, running: 5 })
  const agent = world.live(TREE_ROOT)
  assert.equal(
    resolveRunCapacity(world.ctx, 10, agent, { active: 5, limit: 6 }),
    1,
    'worker.globalMaxConcurrent 6 - activeWorkers 5 leaves one Worker slot',
  )
})

test('active Workers, active Orchestrators and other subagents are each deducted once from maxActiveSubagents', () => {
  const world = createWorld({ limit: 6, running: 4 })
  const agent = world.live(TREE_ROOT)
  world.live('orch-a')
  registerScope('orch-a')
  // running 4 = 1 Worker + 1 orchestrator + 2 other subagents.
  assert.deepEqual(
    [resolveRunCapacity(world.ctx, 9, agent, { active: 1, limit: 9 })],
    [2],
    'maxActiveSubagents 6 - 1 Worker - 1 orchestrator - 2 other subagents = 2',
  )
})

test('other subagents are derived from capacityOf.running minus the own counts and deduct their slots', () => {
  const world = createWorld({ limit: 4, running: 3 })
  const agent = world.live(TREE_ROOT)
  world.live('orch-a')
  registerScope('orch-a')
  // running 3 = no Worker + 1 orchestrator + 2 other subagents.
  assert.equal(
    resolveRunCapacity(world.ctx, 9, agent, { active: 0, limit: 9 }),
    1,
    'maxActiveSubagents 4 - 0 - 1 orchestrator - 2 other = 1',
  )
})

test('a blocked orchestrator holds its own DSH slot but does not consume the Worker budget', () => {
  const world = createWorld({ limit: 5, running: 1 })
  const agent = world.live(TREE_ROOT)
  world.live('orch-blocked')
  registerScope('orch-blocked')
  // One blocked orchestrator holds the single occupied DSH slot (running 1);
  // it must not be subtracted a second time as an unknown subagent.
  assert.equal(
    resolveRunCapacity(world.ctx, 3, agent, { active: 0, limit: 6 }),
    3,
    'worker.maxConcurrent 3 is still allowed beside the blocked orchestrator',
  )
  // The global Worker cap counts Workers only: the orchestrator does not
  // consume one of its slots.
  assert.equal(
    resolveRunCapacity(world.ctx, 3, agent, { active: 0, limit: 1 }),
    1,
    'globalMaxConcurrent 1 - activeWorkers 0 still leaves its one Worker slot',
  )
})

test('only live orchestrators in the caller tree are counted as activeOrchestrators', () => {
  const world = createWorld({ limit: 5, running: 1 })
  const agent = world.live(TREE_ROOT)
  world.live('orch-live')
  registerScope('orch-live')
  registerScope('orch-dead') // durable scope, but no live Session
  world.live('orch-other-tree', 'other-root')
  registerScope('orch-other-tree')
  // running 1 is the one live orchestrator of this tree. The dead scope and
  // the orchestrator of the other tree must not shrink this tree's capacity.
  assert.equal(
    resolveRunCapacity(world.ctx, 4, agent, { active: 0, limit: 9 }),
    4,
    'maxActiveSubagents 5 - 0 - 1 live orchestrator = 4',
  )
})

test('the tree root is not counted as an orchestrator even when it holds a scope', () => {
  const world = createWorld({ limit: 5, running: 1 })
  const agent = world.live(TREE_ROOT)
  registerScope(TREE_ROOT)
  world.live('orch-live')
  registerScope('orch-live')
  assert.equal(
    resolveRunCapacity(world.ctx, 4, agent, { active: 0, limit: 9 }),
    4,
    'the root occupies no DSH slot, so only the live child orchestrator is counted',
  )
})

test('otherSubagents clamps to zero when our own live counts exceed capacityOf.running', () => {
  const world = createWorld({ limit: 4, running: 1 })
  const agent = world.live(TREE_ROOT)
  // Two Workers already hold global slots before DSH has reported both.
  assert.equal(
    resolveRunCapacity(world.ctx, 9, agent, { active: 2, limit: 5 }),
    2,
    'maxActiveSubagents 4 - 2 active Workers = 2 (other clamps to 0)',
  )
})

test('a failed DSH capacity read warns and falls back to the configured Worker caps', () => {
  const world = createWorld({ limit: 9, running: 0 })
  const agent = world.live(TREE_ROOT)
  world.breakCapacity()
  assert.equal(resolveRunCapacity(world.ctx, 9, agent, { active: 2, limit: 5 }), 3)
  assert.equal(world.warnings.length, 1)
  assert.match(String(world.warnings[0]?.[0]), /reading DSH subagent capacity failed/u)
})

test('resolveRunCapacity reads the active count of the current Host-wide Worker limiter', () => {
  const world = createWorld({ limit: 9, running: 1 })
  const agent = world.live(TREE_ROOT)
  const limiter = new GlobalWorkerCapacityLimiter(2)
  assert.equal(hostWorkerCapacity(), limiter)
  const slot = limiter.tryAcquire()
  assert.ok(slot)
  assert.equal(
    resolveRunCapacity(world.ctx, 5, agent),
    1,
    'activeWorkers comes from GlobalWorkerCapacity.active (2 - 1)',
  )
  slot.release()
  assert.equal(resolveRunCapacity(world.ctx, 5, agent), 2)
})
