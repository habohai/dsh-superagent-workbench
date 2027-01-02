import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  DOMAIN_LEAD_PLUGIN_TOOL_ALLOWLIST,
  TOP_LEVEL_PLUGIN_TOOL_POLICY,
  topLevelDeniedPluginTools,
  topLevelToolDenial,
  topLevelToolRole,
} from '../src/top-level-tool-policy.js'
import { createWorkerPolicyRegistry } from '../src/worker-policy.js'
import type { TopLevelToolRoleSource } from '../src/worker-policy.js'

const ALL_PLUGIN_TOOLS = [
  'superagent_workspace',
  'superagent_task',
  'superagent_task_packet',
  'superagent_status',
  'superagent_hygiene',
  'superagent_context',
  'superagent_context_brief',
  'superagent_review',
  'superagent_init',
  'superagent_retro',
  'superagent_notify',
  'superagent_contract_tag',
  'superagent_repair',
  'superagent_git',
  'superagent_repository',
  'superagent_recover',
  'superagent_portfolio',
  'superagent_run',
  'superagent_worker',
]

const NATIVE_TOOLS = ['read', 'bash', 'write', 'glob', 'grep', 'ask_user_question']

/** Minimal Host seam for the top-level role restriction and refresh tests. */
function fakeTopLevelHost(initialTools: readonly string[]) {
  const tools = new Set(initialTools)
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>()
  const activeRestrictions = new WeakMap<object, ReadonlySet<string>[]>()
  const installed: { agentId: string; deny: readonly string[] }[] = []
  const live: Agent[] = []
  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of listeners.get(event) ?? []) listener(...args)
  }
  const visibleNames = (agent: object): string[] => {
    const filters = activeRestrictions.get(agent) ?? []
    return [...tools].filter(name => filters.every(filter => !filter.has(name)))
  }
  const host = {
    logger: { warn() {} },
    agents: { list: () => live },
    on(event: string, listener: (...args: unknown[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
    effect(callback: () => unknown) {
      return callback()
    },
    tools: {
      guard: () => () => {},
      getAll(scope?: object) {
        const names = scope === undefined ? [...tools] : visibleNames(scope)
        return names.map(name => ({ name }))
      },
    },
  }
  const makeAgent = (agentId: string) => {
    const agent = {
      id: agentId,
      session: { header: { origin: 'main' } },
    }
    const agentTools = {
      restrict(filter: { deny?: readonly string[] }) {
        const deny = new Set(filter.deny ?? [])
        const existing = activeRestrictions.get(agent) ?? []
        existing.push(deny)
        activeRestrictions.set(agent, existing)
        installed.push({ agentId, deny: [...deny].sort() })
        emit('tools/change')
        let released = false
        return () => {
          if (released) return
          released = true
          const current = activeRestrictions.get(agent) ?? []
          const index = current.indexOf(deny)
          if (index >= 0) current.splice(index, 1)
          emit('tools/change')
        }
      },
    }
    return Object.assign(agent, { ctx: { tools: agentTools } })
  }
  return {
    ctx: host as unknown as Context,
    tools,
    installed,
    visibleNames,
    makeAgent,
    emit,
    created: async (agent: Agent) => {
      live.push(agent)
      for (const listener of listeners.get('agent/created') ?? []) await listener({ agent })
    },
    dispose: (agent: Agent) => {
      live.splice(live.indexOf(agent), 1)
      emit('agent/disposed', { agent })
    },
  }
}

function roleSource(initial: string[] = []) {
  let members = [...initial]
  const listeners = new Set<() => void | Promise<void>>()
  const source: TopLevelToolRoleSource = {
    domainLeadSessionIds: async () => [...members],
    onDomainLeadChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return {
    source,
    setMembers(next: string[]) {
      members = [...next]
      for (const listener of listeners) listener()
    },
  }
}

test('the top-level role table keeps Domain Lead tools and hides every plugin tool from an ordinary Session', () => {
  assert.equal(DOMAIN_LEAD_PLUGIN_TOOL_ALLOWLIST.length, 16)
  assert.deepEqual(
    [...ALL_PLUGIN_TOOLS].filter(name => !TOP_LEVEL_PLUGIN_TOOL_POLICY['domain-lead'].has(name)).sort(),
    ['superagent_portfolio', 'superagent_run', 'superagent_worker'],
  )
  assert.equal(TOP_LEVEL_PLUGIN_TOOL_POLICY.ordinary.size, 0)
  assert.deepEqual(topLevelDeniedPluginTools('domain-lead', [...NATIVE_TOOLS, ...ALL_PLUGIN_TOOLS]), [
    'superagent_portfolio',
    'superagent_run',
    'superagent_worker',
  ])
  assert.deepEqual(topLevelDeniedPluginTools('ordinary', [...NATIVE_TOOLS, ...ALL_PLUGIN_TOOLS]), [...ALL_PLUGIN_TOOLS])
  for (const native of NATIVE_TOOLS) {
    assert.equal(topLevelToolDenial('ordinary', native), undefined)
    assert.equal(topLevelToolDenial('domain-lead', native), undefined)
  }
  assert.equal(topLevelToolDenial('domain-lead', 'superagent_task'), undefined)
  const runDenial = topLevelToolDenial('domain-lead', 'superagent_run')
  assert.equal(runDenial?.info.code, 'DOMAIN_LEAD_TOOL_NOT_ALLOWED')
  assert.match(runDenial?.reason ?? '', /Portfolio Controller/u)
  assert.match(runDenial?.reason ?? '', /Run Orchestrator/u)
  const workerDenial = topLevelToolDenial('domain-lead', 'superagent_worker')
  assert.match(workerDenial?.reason ?? '', /Portfolio Controller/u)
  assert.match(workerDenial?.reason ?? '', /Run Orchestrator/u)
  const portfolioDenial = topLevelToolDenial('domain-lead', 'superagent_portfolio')
  assert.match(portfolioDenial?.reason ?? '', /Portfolio Controller/u)
  assert.equal(topLevelToolDenial('ordinary', 'superagent_workspace')?.info.code, 'ORDINARY_SESSION_PLUGIN_TOOL_FORBIDDEN')
  assert.equal(topLevelToolRole(false), 'ordinary')
  assert.equal(topLevelToolRole(true), 'domain-lead')
})

test('startup installs the top-level mask once after all late plugin registrations', async () => {
  const host = fakeTopLevelHost([...NATIVE_TOOLS, 'superagent_workspace'])
  const agent = host.makeAgent('top-level-startup')
  await host.created(agent as unknown as Agent)
  const registry = createWorkerPolicyRegistry(host.ctx, roleSource(['top-level-startup']).source)
  try {
    // These registrations happen after the task-domain policy object already
    // exists. They must not trigger an early mask that is replaced later.
    host.tools.add('superagent_portfolio')
    host.tools.add('superagent_run')
    host.tools.add('superagent_worker')
    host.tools.add('superagent_status')
    host.tools.add('superagent_hygiene')
    host.tools.add('superagent_retro')
    host.tools.add('superagent_notify')
    host.emit('tools/change')
    assert.equal(host.installed.length, 0, 'no role mask is installed during pending startup registration')

    await registry.refreshTopLevelToolRoles()
    assert.equal(host.installed.length, 1, 'the completed tool set produces one installation, not one per domain')
    assert.deepEqual(host.installed[0]?.deny, [
      'superagent_portfolio',
      'superagent_run',
      'superagent_worker',
    ])
    const visible = host.visibleNames(agent)
    for (const allowed of [
      'superagent_status',
      'superagent_hygiene',
      'superagent_retro',
      'superagent_notify',
    ]) {
      assert.ok(visible.includes(allowed), `${allowed} is a Domain Lead tool and stays visible`)
    }
  } finally {
    await registry.refreshTopLevelToolRoles()
  }
})

test('a created top-level Session waits for a pending role refresh instead of applying a stale snapshot', async () => {
  const host = fakeTopLevelHost([...NATIVE_TOOLS, ...ALL_PLUGIN_TOOLS])
  const members = ['top-level-pending']
  let releaseRead: (() => void) | undefined
  let readStarted: (() => void) | undefined
  const started = new Promise<void>(resolve => { readStarted = resolve })
  const gate = new Promise<void>(resolve => { releaseRead = resolve })
  let firstRead = true
  const source: TopLevelToolRoleSource = {
    async domainLeadSessionIds() {
      if (firstRead) {
        firstRead = false
        readStarted?.()
        await gate
      }
      return [...members]
    },
    onDomainLeadChange() {
      return () => {}
    },
  }
  const registry = createWorkerPolicyRegistry(host.ctx, source)
  try {
    const refreshing = registry.refreshTopLevelToolRoles()
    await started
    const agent = host.makeAgent('top-level-pending')
    const created = host.created(agent as unknown as Agent).then(() => host.visibleNames(agent))
    releaseRead?.()
    await Promise.all([refreshing, created])
    const visibleAtCreation = await created
    assert.deepEqual(
      visibleAtCreation.filter(name => name.startsWith('superagent_')).sort(),
      [...DOMAIN_LEAD_PLUGIN_TOOL_ALLOWLIST].sort(),
      'the creation event derives its role from the queued refresh, never the older empty membership',
    )
  } finally {
    releaseRead?.()
    await registry.refreshTopLevelToolRoles()
  }
})

test('top-level tool masks refresh across role changes without reinstalling an unchanged deny set', async () => {
  const host = fakeTopLevelHost([...NATIVE_TOOLS, ...ALL_PLUGIN_TOOLS])
  const roles = roleSource()
  const registry = createWorkerPolicyRegistry(host.ctx, roles.source)
  try {
    const agent = host.makeAgent('top-level-unit')
    await host.created(agent as unknown as Agent)
    await registry.refreshTopLevelToolRoles()
    assert.deepEqual(
      host.visibleNames(agent).filter(name => name.startsWith('superagent_')).sort(),
      [],
      'ordinary Sessions see no plugin tools',
    )
    assert.ok(host.visibleNames(agent).includes('read'))

    const ordinaryInstalls = host.installed.length
    host.emit('tools/change')
    assert.equal(host.installed.length, ordinaryInstalls, 'the same deny set is not reinstalled')

    roles.setMembers(['top-level-unit'])
    await registry.refreshTopLevelToolRoles()
    assert.deepEqual(
      host.visibleNames(agent).filter(name => name.startsWith('superagent_')).sort(),
      [...DOMAIN_LEAD_PLUGIN_TOOL_ALLOWLIST].sort(),
    )
    assert.deepEqual(host.installed.at(-1)?.deny, ['superagent_portfolio', 'superagent_run', 'superagent_worker'])

    const domainLeadInstalls = host.installed.length
    host.emit('tools/change')
    assert.equal(host.installed.length, domainLeadInstalls, 'the Domain Lead deny set is stable')

    host.tools.add('superagent_probe_late')
    host.emit('tools/change')
    assert.equal(host.visibleNames(agent).includes('superagent_probe_late'), false)
    assert.deepEqual(host.installed.at(-1)?.deny, [
      'superagent_portfolio',
      'superagent_probe_late',
      'superagent_run',
      'superagent_worker',
    ])

    roles.setMembers([])
    await registry.refreshTopLevelToolRoles()
    assert.deepEqual(
      host.visibleNames(agent).filter(name => name.startsWith('superagent_')).sort(),
      [],
      'release demotes the old Domain Lead to an ordinary Session',
    )

    roles.setMembers(['top-level-unit'])
    host.dispose(agent as unknown as Agent)
    const resumed = host.makeAgent('top-level-unit')
    await host.created(resumed as unknown as Agent)
    assert.deepEqual(
      host.visibleNames(resumed).filter(name => name.startsWith('superagent_')).sort(),
      [...DOMAIN_LEAD_PLUGIN_TOOL_ALLOWLIST].sort(),
      'a restored Session re-derives its role from the durable membership',
    )
    assert.ok(host.visibleNames(resumed).includes('read'))
  } finally {
    await registry.refreshTopLevelToolRoles()
  }
})
