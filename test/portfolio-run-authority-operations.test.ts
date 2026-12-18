import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  PORTFOLIO_AUTHORITY_ACTIONS,
  PORTFOLIO_AUTHORITY_COMMAND_NAME,
  PORTFOLIO_AUTHORITY_HUMAN_GRANTER,
  PortfolioAuthorityError,
  createPortfolioRunAuthorityOperations,
  parsePortfolioAuthorityCommandInput,
} from '../src/portfolio-run-authority-operations.js'
import {
  PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS,
  PortfolioRunAuthorityStore,
  runAuthorityCovers,
} from '../src/portfolio-run-authority.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'

const AGENT = { id: 'authority-session' } as unknown as Agent
const HUMAN_COMMAND_ID = 'cmd-human-authority'
const SECOND_COMMAND_ID = 'cmd-human-authority-2'

function contextWith(events: readonly unknown[]): Context {
  return {
    sessionQuery: {
      async readSession() {
        return { events }
      },
    },
  } as unknown as Context
}

function humanCommandEvent(commandId: string, sourceKind = 'user'): unknown {
  return {
    type: 'command/run',
    seq: 1,
    data: {
      commandId,
      name: PORTFOLIO_AUTHORITY_COMMAND_NAME,
      source: { kind: sourceKind },
    },
  }
}

function workspaceOperations(root: string): Pick<WorkspaceOperations, 'list'> {
  return {
    async list() {
      return {
        workspaces: [{
          root,
          title: 'Authority fixture',
          initEligible: false,
          origin: 'discovered',
          registered: true,
        }],
      }
    },
  }
}

async function withHome<T>(label: string, run: (home: string) => Promise<T>): Promise<T> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

test('the human command grants, reads, and revokes the one run authority record', async () => {
  await withHome('authority-ops-human', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'authority-ops-human-workspace-')))
    try {
      const events = [humanCommandEvent(HUMAN_COMMAND_ID), humanCommandEvent(SECOND_COMMAND_ID)]
      const operations = createPortfolioRunAuthorityOperations(contextWith(events), {
        workspace: workspaceOperations(root),
        store: new PortfolioRunAuthorityStore(),
      })

      const granted = await operations.grant({
        agent: AGENT,
        commandId: HUMAN_COMMAND_ID,
        scope: { kind: 'selected', items: [{ workspace: root, feature: 'alpha' }] },
      })
      assert.equal(granted.status, 'granted')
      assert.equal(granted.authority.status, 'active')
      assert.equal(granted.authority.grantedBy, PORTFOLIO_AUTHORITY_HUMAN_GRANTER)
      assert.equal('expiresAt' in granted.authority, false, 'the authority never expires')
      assert.deepEqual(granted.authority.scope, {
        kind: 'selected',
        items: [{ workspace: root, feature: 'alpha' }],
      })
      assert.equal(runAuthorityCovers(granted.authority, root, 'alpha'), true)
      assert.match(granted.message, /never expires/u)

      // The panel status read returns the same record and the open items.
      const status = await operations.status()
      assert.equal(status.authority?.id, granted.authority.id)
      assert.deepEqual(status.openDecisions, [...PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS])
      assert.equal(status.openDecisions.length, 5)

      // A second human command replaces the one record (no accumulation).
      const replaced = await operations.grant({
        agent: AGENT,
        commandId: SECOND_COMMAND_ID,
        scope: { kind: 'all' },
      })
      assert.equal(replaced.authority.id === granted.authority.id, false)
      assert.deepEqual((await operations.status()).authority?.scope, { kind: 'all' })

      const revoked = await operations.revoke({ agent: AGENT, commandId: SECOND_COMMAND_ID })
      assert.equal(revoked.status, 'revoked')
      assert.equal(revoked.authority?.status, 'revoked')
      assert.equal(revoked.authority?.revokedBy, PORTFOLIO_AUTHORITY_HUMAN_GRANTER)
      assert.ok(revoked.authority?.revokedAt)
      assert.equal(runAuthorityCovers(revoked.authority, root, 'alpha'), false)

      // A repeated revoke is idempotent and keeps the first revoke time.
      const again = await operations.revoke({ agent: AGENT, commandId: SECOND_COMMAND_ID })
      assert.equal(again.status, 'revoked')
      assert.equal(again.authority?.revokedAt, revoked.authority?.revokedAt)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('selected Workspace roots are canonicalized at grant time and unknown roots are refused', async () => {
  await withHome('authority-ops-canonical-root', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'authority-ops-canonical-workspace-')))
    const aliasBase = await mkdtemp(join(tmpdir(), 'authority-ops-canonical-alias-'))
    const alias = join(aliasBase, 'workspace-link')
    await symlink(root, alias)
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'authority-ops-canonical-outside-')))
    try {
      const commandIds = ['cmd-slash', 'cmd-symlink', 'cmd-relative', 'cmd-unknown', 'cmd-missing']
      const events = commandIds.map(commandId => humanCommandEvent(commandId))
      const operations = createPortfolioRunAuthorityOperations(contextWith(events), {
        workspace: workspaceOperations(root),
        store: new PortfolioRunAuthorityStore(),
      })
      const variants = [
        { commandId: 'cmd-slash', root: `${root}/`, label: 'trailing slash' },
        { commandId: 'cmd-symlink', root: alias, label: 'symlink' },
        { commandId: 'cmd-relative', root: relative(process.cwd(), root), label: 'relative path' },
      ]
      let previousId: string | undefined
      for (const variant of variants) {
        const granted = await operations.grant({
          agent: AGENT,
          commandId: variant.commandId,
          scope: { kind: 'selected', items: [{ workspace: variant.root, feature: 'alpha' }] },
        })
        assert.deepEqual(
          granted.authority.scope,
          { kind: 'selected', items: [{ workspace: root, feature: 'alpha' }] },
          `${variant.label} is stored as the canonical Workspace root`,
        )
        assert.equal(runAuthorityCovers(granted.authority, root, 'alpha'), true)
        const stored = await new PortfolioRunAuthorityStore().read()
        assert.deepEqual(
          stored.authority?.scope,
          { kind: 'selected', items: [{ workspace: root, feature: 'alpha' }] },
          `${variant.label} is persisted canonically`,
        )
        assert.notEqual(granted.authority.id, previousId)
        previousId = granted.authority.id
      }

      // An unknown root is refused before the one stored record is replaced.
      const beforeRefusal = (await new PortfolioRunAuthorityStore().read()).authority
      await assert.rejects(
        operations.grant({
          agent: AGENT,
          commandId: 'cmd-unknown',
          scope: { kind: 'selected', items: [{ workspace: outside, feature: 'alpha' }] },
        }),
        (error: unknown) => error instanceof PortfolioAuthorityError
          && error.code === 'invalid-request'
          && /not a Superagent Workspace known/u.test(error.message),
      )
      await assert.rejects(
        operations.grant({
          agent: AGENT,
          commandId: 'cmd-missing',
          scope: { kind: 'selected', items: [{ workspace: join(root, 'does-not-exist'), feature: 'alpha' }] },
        }),
        (error: unknown) => error instanceof PortfolioAuthorityError
          && error.code === 'invalid-request'
          && /the path does not exist/u.test(error.message),
      )
      const afterRefusal = (await new PortfolioRunAuthorityStore().read()).authority
      assert.equal(afterRefusal?.id, beforeRefusal?.id, 'a refused grant never replaces the stored record')
      assert.deepEqual(afterRefusal?.scope, {
        kind: 'selected',
        items: [{ workspace: root, feature: 'alpha' }],
      })
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(aliasBase, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
})

test('a model-originated grant or revoke is refused and writes no record', async () => {
  await withHome('authority-ops-model', async (home) => {
    // No command/run record exists for the forged id: a model path cannot
    // obtain the human command evidence the command handler receives.
    const operations = createPortfolioRunAuthorityOperations(
      contextWith([{ type: 'assistant/message', seq: 1, data: {} }]),
      { workspace: workspaceOperations('/ws/one'), store: new PortfolioRunAuthorityStore() },
    )
    await assert.rejects(
      operations.grant({ agent: AGENT, commandId: 'cmd-model-forged', scope: { kind: 'all' } }),
      (error: unknown) => error instanceof PortfolioAuthorityError
        && error.code === 'human-command-required'
        && /model cannot grant itself/u.test(error.message),
    )
    await assert.rejects(
      operations.revoke({ agent: AGENT, commandId: 'cmd-model-forged' }),
      (error: unknown) => error instanceof PortfolioAuthorityError
        && error.code === 'human-command-required',
    )
    await assert.rejects(
      operations.grant({ agent: AGENT, commandId: '', scope: { kind: 'all' } }),
      (error: unknown) => error instanceof PortfolioAuthorityError
        && error.code === 'human-command-required',
    )

    // A command record for a different name, or one whose source is not the
    // human UI, is not enough either.
    const wrongCommand = createPortfolioRunAuthorityOperations(
      contextWith([{
        type: 'command/run',
        seq: 1,
        data: { commandId: 'cmd-wrong', name: 'superagent-run', source: { kind: 'user' } },
      }]),
      { workspace: workspaceOperations('/ws/one'), store: new PortfolioRunAuthorityStore() },
    )
    await assert.rejects(
      wrongCommand.grant({ agent: AGENT, commandId: 'cmd-wrong', scope: { kind: 'all' } }),
      /human-issued/u,
    )
    const wrongSource = createPortfolioRunAuthorityOperations(
      contextWith([humanCommandEvent('cmd-source', 'assistant')]),
      { workspace: workspaceOperations('/ws/one'), store: new PortfolioRunAuthorityStore() },
    )
    await assert.rejects(
      wrongSource.grant({ agent: AGENT, commandId: 'cmd-source', scope: { kind: 'all' } }),
      /human-issued/u,
    )

    // Nothing was written by any refused call.
    const directory = join(home, 'data', 'dsh-superagent-workbench')
    const entries = await readdir(directory).catch(() => [] as string[])
    assert.deepEqual(entries, [], 'a refused grant never creates the authority file')
  })
})

test('the option query lists known feature directories and ignores hidden or non-directory entries', async () => {
  await withHome('authority-ops-options', async () => {
    const root = await mkdtemp(join(tmpdir(), 'authority-options-workspace-'))
    try {
      for (const feature of ['beta', 'alpha', '.hidden']) {
        await mkdir(join(root, '.scratch', feature), { recursive: true })
      }
      await writeFile(join(root, '.scratch', 'not-a-feature.txt'), 'not a directory\n', 'utf8')
      const operations = createPortfolioRunAuthorityOperations(contextWith([]), {
        workspace: workspaceOperations(root),
        store: new PortfolioRunAuthorityStore(),
      })
      const options = await operations.options()
      assert.equal(options.workspaces.length, 1)
      assert.equal(options.workspaces[0].root, root)
      assert.deepEqual(options.workspaces[0].features, ['alpha', 'beta'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('the authority command grammar is narrow and rejects a malformed grant', () => {
  assert.deepEqual(parsePortfolioAuthorityCommandInput('{"action":"status"}'), { action: 'status' })
  assert.deepEqual(parsePortfolioAuthorityCommandInput('{"action":"options"}'), { action: 'options' })
  assert.deepEqual(
    parsePortfolioAuthorityCommandInput('{"action":"revoke","reason":"  human decision  "}'),
    { action: 'revoke', reason: 'human decision' },
  )
  assert.deepEqual(
    parsePortfolioAuthorityCommandInput(JSON.stringify({
      action: 'grant',
      scope: { kind: 'selected', items: [{ workspace: ' /ws/one ', feature: ' alpha ' }] },
    })),
    {
      action: 'grant',
      scope: { kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] },
    },
  )

  assert.throws(() => parsePortfolioAuthorityCommandInput(''), /expected a json/i)
  assert.throws(() => parsePortfolioAuthorityCommandInput('{'), /valid json/i)
  assert.throws(() => parsePortfolioAuthorityCommandInput('[]'), /json object/i)
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"grant"}'),
    /scope is required/u,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"grant","scope":{"kind":"selected","items":[]}}'),
    /at least one/u,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"status","scope":{"kind":"all"}}'),
    /only supported for grant/u,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"grant","scope":{"kind":"all"},"extra":true}'),
    /unsupported run-authority command field/i,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"grant","scope":{"kind":"all"},"reason":"because"}'),
    /reason is only supported for revoke/u,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"widen"}'),
    /unsupported run-authority action/i,
  )
  assert.deepEqual([...PORTFOLIO_AUTHORITY_ACTIONS], ['status', 'options', 'grant', 'revoke'])
})
